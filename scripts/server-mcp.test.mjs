import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  writeLiveQuotaCache,
  captureCurrentAccountSnapshot,
  clearQuotaCache,
  clearPendingSwitchState
} from './account-manager.mjs';
import { App, applyHostStyleVariables } from '../mcp-app/vendor/ext-apps-lite.mjs';
import {
  trimCssSafely,
  prepareSdkBody,
  sanitizeInlineScript,
  buildDashboardHtml
} from './build-mcp-app.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SERVER_MJS = path.join(ROOT, 'sidecars', 'context-panel', 'server.mjs');
const MCP_MJS = path.join(ROOT, 'scripts', 'mcp-app-server.mjs');
const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

function encodeVarint(val) {
  let v = BigInt(val);
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function pbVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function pbBytes(fieldNum, buf) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function writeSampleConvDb(appDataDir, convId, {
  model = 'Gemini 4 Neon (Medium)',
  input = 12000,
  output = 300,
  cached = 4500,
  ttftSec = 1,
  streamSec = 2,
  bodyTokens = 150,
  ts = Math.floor(Date.now() / 1000) - 60
} = {}) {
  const convDir = path.join(appDataDir, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const dbPath = path.join(convDir, `${convId}.db`);
  const usage = Buffer.concat([
    pbVarint(1, 0),
    pbVarint(2, input),
    pbVarint(3, output),
    pbVarint(5, cached),
    pbVarint(10, bodyTokens)
  ]);
  const timing = pbBytes(4, pbVarint(1, ts));
  const wrapped = Buffer.concat([
    pbBytes(4, usage),
    pbBytes(9, timing),
    pbBytes(11, pbVarint(1, ttftSec)),
    pbBytes(12, pbVarint(1, streamSec)),
    pbBytes(19, Buffer.from(model, 'utf8'))
  ]);
  const genBlob = pbBytes(1, wrapped);
  const stepMeta = pbBytes(1, pbVarint(1, ts));
  const stepPayload = pbBytes(20, Buffer.concat([pbBytes(1, Buffer.from('Done', 'utf8')), pbVarint(12, 2)]));

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);');
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (1, 15, 3, ?, ?)').run(stepMeta, stepPayload);
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(genBlob);
  } finally {
    db.close();
  }
  return dbPath;
}

function createIsolatedEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-server-mcp-e2e-'));
  const appDataDir = path.join(root, 'app_data');
  const pluginDataDir = path.join(root, 'plugin_data');
  const configDir = path.join(root, 'config');
  const backupDir = path.join(root, 'backups');
  const localAppData = path.join(root, 'local_app_data');
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });

  return {
    root,
    appDataDir,
    pluginDataDir,
    configDir,
    backupDir,
    env: {
      ...process.env,
      ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
      ANTIGRAVITY_SIDECAR_UI_TOKEN: '',
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      AGY_CONTEXT_PLUGIN_DATA_DIR: pluginDataDir,
      AGY_CONTEXT_CONFIG_DIR: configDir,
      AGY_CONTEXT_BACKUP_DIR: backupDir,
      AGY_CONTEXT_TEST_MODE: '1',
      LOCALAPPDATA: localAppData,
      AGY_CONTEXT_BINARY: path.join(root, 'nonexistent-binary-placeholder')
    }
  };
}

function writeSampleTranscript(appDataDir, convId, tokens = 180000) {
  const logsDir = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, 'transcript.jsonl');
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      content: 'Analyze context usage',
      created_at: '2026-12-01T10:00:00Z'
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'Gemini 4 Neon (Medium)',
      input_tokens: Math.round(tokens * 0.4),
      cache_read_tokens: Math.round(tokens * 0.6),
      output_tokens: 450,
      content: 'Analysis complete.',
      created_at: '2026-12-01T10:00:05Z'
    })
  ];
  fs.writeFileSync(transcriptPath, lines.join('\n') + '\n', 'utf8');
  return transcriptPath;
}

async function startSidecar(isoEnv) {
  const child = spawn(process.execPath, [SERVER_MJS], {
    cwd: ROOT,
    env: isoEnv.env,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stderrBuf = '';
  child.stderr.on('data', (d) => {
    stderrBuf += d.toString('utf8');
  });

  const info = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Sidecar startup timed out. stderr=${stderrBuf}`));
    }, 10000);

    const onExit = (code) => {
      clearTimeout(timer);
      reject(new Error(`Sidecar exited prematurely (${code}): ${stderrBuf}`));
    };
    child.once('exit', onExit);

    let outBuf = '';
    child.stdout.on('data', (chunk) => {
      outBuf += chunk.toString('utf8');
      const m = outBuf.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(timer);
        child.off('exit', onExit);
        const port = Number(m[1]);
        const rtPath = path.join(isoEnv.pluginDataDir, 'sidecar-runtime.json');
        // Give runtime descriptor a tick to appear if listen callback finishes right after log
        const checkRt = () => {
          if (fs.existsSync(rtPath)) {
            const rt = JSON.parse(fs.readFileSync(rtPath, 'utf8'));
            resolve({ child, port, token: rt.token, runtimePath: rtPath });
          } else {
            setTimeout(checkRt, 20);
          }
        };
        checkRt();
      }
    });
  });

  return info;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.kill('SIGTERM'); } catch { resolve(); }
  });
}

function httpReq({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

function openSse(port, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method: 'GET',
      path: `/api/events?token=${encodeURIComponent(token)}`
    }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE failed with status ${res.statusCode}`));
        return;
      }
      const events = [];
      const waiters = [];
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let sep;
        while ((sep = buf.indexOf('\n\n')) !== -1) {
          const rawFrame = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          if (!rawFrame || rawFrame.startsWith(':')) continue;
          let eventName = 'message';
          let dataStr = '';
          for (const line of rawFrame.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
          }
          let parsed = dataStr;
          try { parsed = JSON.parse(dataStr); } catch {}
          const ev = { event: eventName, data: parsed };
          events.push(ev);
          while (waiters.length > 0) {
            const w = waiters[0];
            if (w.predicate(ev)) {
              waiters.shift();
              w.resolve(ev);
            } else {
              break;
            }
          }
        }
      });

      resolve({
        close: () => {
          try { req.destroy(); } catch {}
        },
        waitForEvent(eventName, timeoutMs = 4000) {
          const existing = events.find((e) => e.event === eventName);
          if (existing) return Promise.resolve(existing);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => {
              const idx = waiters.indexOf(entry);
              if (idx !== -1) waiters.splice(idx, 1);
              rejWait(new Error(`Timed out waiting for SSE event "${eventName}"`));
            }, timeoutMs);
            const entry = {
              predicate: (ev) => ev.event === eventName,
              resolve: (ev) => {
                clearTimeout(timer);
                resWait(ev);
              }
            };
            waiters.push(entry);
          });
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function startMcpClient(env) {
  const child = spawn(process.execPath, [MCP_MJS], {
    cwd: ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const pending = new Map();
  const notifications = [];
  let nextId = 1;
  let stderr = '';

  child.stderr.on('data', (d) => {
    stderr += d.toString('utf8');
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(p.timer);
      p.resolve(msg);
    } else if (msg.id === null && msg.error && pending.has('__parse_err__')) {
      const p = pending.get('__parse_err__');
      pending.delete('__parse_err__');
      clearTimeout(p.timer);
      p.resolve(msg);
    } else if (msg.method) {
      notifications.push(msg);
    }
  });

  return {
    child,
    notifications,
    getStderr: () => stderr,
    request(method, params = {}, timeoutMs = 8000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP request "${method}" timed out. stderr=${stderr}`));
        }, timeoutMs);
        pending.set(id, { resolve, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    sendRawLine(rawLine, expectParseError = false, timeoutMs = 4000) {
      if (!expectParseError) {
        child.stdin.write(`${rawLine}\n`);
        return Promise.resolve(null);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete('__parse_err__');
          reject(new Error('Timed out waiting for -32700 parse error'));
        }, timeoutMs);
        pending.set('__parse_err__', { resolve, timer });
        child.stdin.write(`${rawLine}\n`);
      });
    },
    close: async () => {
      rl.close();
      try { child.stdin.end(); } catch {}
      await stopChild(child);
    }
  };
}

test('Sidecar lifecycle, static files, security enforcement, SSE, and context/preset APIs', async () => {
  const iso = createIsolatedEnv();
  const convId = 'conv-e2e-alpha';
  writeSampleTranscript(iso.appDataDir, convId, 180000);

  const sidecar = await startSidecar(iso);
  let sse = null;
  try {
    assert.ok(sidecar.port > 0, 'bound ephemeral port > 0');
    assert.ok(sidecar.token && sidecar.token.length >= 32, 'ephemeral cryptographic token generated');

    // 1. Static lifecycle: / , /sidecar.css, /preload.js
    const indexRes = await httpReq({ port: sidecar.port, reqPath: '/' });
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers['cache-control'], 'no-cache');
    assert.ok(indexRes.text.includes(`window.__AGY_SIDECAR_TOKEN__ = "${sidecar.token}"`));
    const headEndIdx = indexRes.text.indexOf('</head>');
    const tokIdx = indexRes.text.indexOf('window.__AGY_SIDECAR_TOKEN__');
    const preloadScriptIdx = indexRes.text.indexOf('<script src="/preload.js">');
    assert.ok(tokIdx > 0 && tokIdx < preloadScriptIdx && preloadScriptIdx < headEndIdx);

    const cssRes = await httpReq({ port: sidecar.port, reqPath: '/sidecar.css' });
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers['content-type'] || '', /text\/css/);
    assert.equal(cssRes.headers['cache-control'], 'no-cache');

    const preloadRes = await httpReq({ port: sidecar.port, reqPath: '/preload.js' });
    assert.equal(preloadRes.status, 200);
    assert.equal(preloadRes.headers['cache-control'], 'no-cache');
    assert.ok(preloadRes.text.includes('X-Sidecar-Token'));
    assert.ok(preloadRes.text.includes('application/json'));

    // 2. Security checks
    const unauth = await httpReq({ port: sidecar.port, reqPath: '/api/health' });
    assert.equal(unauth.status, 401);

    const wrongHost = await httpReq({
      port: sidecar.port,
      reqPath: '/api/health',
      headers: { Host: `evil.com:${sidecar.port}`, 'X-Sidecar-Token': sidecar.token }
    });
    assert.equal(wrongHost.status, 403);

    const ipv6Host = await httpReq({
      port: sidecar.port,
      reqPath: '/api/health',
      headers: { Host: `[::1]:${sidecar.port}`, 'X-Sidecar-Token': sidecar.token }
    });
    assert.equal(ipv6Host.status, 200);

    const bareIpv6Host = await httpReq({
      port: sidecar.port,
      reqPath: '/api/health',
      headers: { Host: '::1', 'X-Sidecar-Token': sidecar.token }
    });
    assert.equal(bareIpv6Host.status, 200);

    const badOrigin = await httpReq({
      port: sidecar.port,
      reqPath: '/api/health',
      headers: { Origin: 'https://evil.example', 'X-Sidecar-Token': sidecar.token }
    });
    assert.equal(badOrigin.status, 403);

    const postQueryToken = await httpReq({
      port: sidecar.port,
      method: 'POST',
      reqPath: `/api/context/preset?token=${encodeURIComponent(sidecar.token)}`,
      headers: { 'Content-Type': 'application/json' },
      body: { preset: '900k' }
    });
    assert.equal(postQueryToken.status, 401);

    const missingCt = await httpReq({
      port: sidecar.port,
      method: 'POST',
      reqPath: '/api/context/preset',
      headers: { 'X-Sidecar-Token': sidecar.token, 'Content-Type': 'text/plain' },
      body: '{"preset":"900k"}'
    });
    assert.equal(missingCt.status, 415);

    const postStatic = await httpReq({
      port: sidecar.port,
      method: 'POST',
      reqPath: '/sidecar.css',
      headers: { 'Content-Type': 'application/json' },
      body: {}
    });
    assert.equal(postStatic.status, 405);

    const badUrl = await httpReq({
      port: sidecar.port,
      reqPath: '//evil.example/api/health',
      headers: { 'X-Sidecar-Token': sidecar.token }
    });
    assert.equal(badUrl.status, 400);

    // 3. Health + Accounts-bundle + Dashboard-bootstrap + Customization HEAD
    const healthRes = await httpReq({
      port: sidecar.port,
      reqPath: '/api/health',
      headers: { 'X-Sidecar-Token': sidecar.token }
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.ok, true);
    assert.equal(healthRes.json.port, sidecar.port);
    assert.equal(healthRes.json.pid, sidecar.child.pid);

    const bundleRes = await httpReq({
      port: sidecar.port,
      reqPath: '/api/accounts-bundle',
      headers: { 'X-Sidecar-Token': sidecar.token }
    });
    assert.equal(bundleRes.status, 200);
    assert.ok('quota' in bundleRes.json && 'accounts' in bundleRes.json);

    const bootRes = await httpReq({
      port: sidecar.port,
      reqPath: '/api/dashboard-bootstrap?wait=1',
      headers: { 'X-Sidecar-Token': sidecar.token }
    });
    assert.equal(bootRes.status, 200);
    assert.ok('unlockStatus' in bootRes.json && bootRes.json.unlockStatus !== null);

    const custHead = await httpReq({
      port: sidecar.port,
      method: 'HEAD',
      reqPath: '/api/customization',
      headers: { 'X-Sidecar-Token': sidecar.token, Origin: `http://127.0.0.1:${sidecar.port}` }
    });
    assert.equal(custHead.status, 200);
    assert.equal(custHead.text, '');
    assert.equal(custHead.headers['access-control-allow-origin'], `http://127.0.0.1:${sidecar.port}`);

    // 4. SSE /api/events + jump-conversation
    sse = await openSse(sidecar.port, sidecar.token);
    const readyEv = await sse.waitForEvent('ready');
    assert.equal(readyEv.data.ok, true);

    const jumpRes = await httpReq({
      port: sidecar.port,
      method: 'POST',
      reqPath: '/api/ui-commands/jump-conversation',
      headers: { 'X-Sidecar-Token': sidecar.token, 'Content-Type': 'application/json' },
      body: { conversationId: convId }
    });
    assert.equal(jumpRes.status, 200);
    assert.equal(jumpRes.json.delivered, true);
    assert.equal(jumpRes.json.transport, 'sse');

    const jumpEv = await sse.waitForEvent('jump-conversation');
    assert.equal(jumpEv.data.conversationId, convId);

    // 5. /api/context validation & preset 900k atomic effectiveLimit/usagePercent/remainingTokens
    const missingConv = await httpReq({
      port: sidecar.port,
      reqPath: '/api/context?conversationId=nonexistent-id-404',
      headers: { 'X-Sidecar-Token': sidecar.token }
    });
    assert.equal(missingConv.status, 404);

    const badPreset = await httpReq({
      port: sidecar.port,
      method: 'POST',
      reqPath: '/api/context/preset',
      headers: { 'X-Sidecar-Token': sidecar.token, 'Content-Type': 'application/json' },
      body: { preset: 'invalid-preset' }
    });
    assert.equal(badPreset.status, 400);

    const badTarget = await httpReq({
      port: sidecar.port,
      method: 'POST',
      reqPath: '/api/context/unlock',
      headers: { 'X-Sidecar-Token': sidecar.token, 'Content-Type': 'application/json' },
      body: { target: 'unknown-target-id' }
    });
    assert.equal(badTarget.status, 400);

    const set900k = await httpReq({
      port: sidecar.port,
      method: 'POST',
      reqPath: '/api/context/preset',
      headers: { 'X-Sidecar-Token': sidecar.token, 'Content-Type': 'application/json' },
      body: { preset: '900k' }
    });
    assert.equal(set900k.status, 200);
    assert.equal(set900k.json.preset, '900k');

    const ctxRes = await httpReq({
      port: sidecar.port,
      reqPath: `/api/context?conversationId=${convId}`,
      headers: { 'X-Sidecar-Token': sidecar.token }
    });
    assert.equal(ctxRes.status, 200);
    assert.equal(ctxRes.json.overview.activePreset, '900k');
    assert.equal(ctxRes.json.overview.effectiveLimit, 900000);
    assert.equal(ctxRes.json.overview.usagePercent, 20);
    assert.equal(ctxRes.json.overview.remainingTokens, 720000);

    // 6. Reload cache invalidation & oversized body 413 Connection: close
    const reloadRes = await httpReq({
      port: sidecar.port,
      method: 'POST',
      reqPath: '/api/plugin/reload',
      headers: { 'X-Sidecar-Token': sidecar.token, 'Content-Type': 'application/json' },
      body: { mode: 'invalidate-cache' }
    });
    assert.equal(reloadRes.status, 200);
    assert.equal(reloadRes.json.cacheCleared, true);

    const tooBigRes = await httpReq({
      port: sidecar.port,
      method: 'POST',
      reqPath: '/api/context/preset',
      headers: { 'X-Sidecar-Token': sidecar.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: '900k', pad: 'a'.repeat(1024 * 1024 + 128) })
    });
    assert.equal(tooBigRes.status, 413);
    assert.equal(tooBigRes.headers.connection, 'close');

    // 7. Re-warm bootstrap after invalidation & verify MCP open_context_dashboard receives unlockStatus & preset
    const rewarmRes = await httpReq({
      port: sidecar.port,
      reqPath: '/api/dashboard-bootstrap?wait=1',
      headers: { 'X-Sidecar-Token': sidecar.token }
    });
    assert.equal(rewarmRes.status, 200);
    assert.ok(rewarmRes.json.unlockStatus);

    const mcpClient = startMcpClient(iso.env);
    try {
      await mcpClient.request('initialize', {
        protocolVersion: '2026-01-26',
        capabilities: {},
        clientInfo: { name: 'bootstrap-test', version: '1.0.0' }
      });
      const openDash = await mcpClient.request('tools/call', {
        name: 'open_context_dashboard',
        arguments: { tab: 'system' }
      });
      assert.notEqual(openDash.result.isError, true);
      assert.equal(openDash.result.structuredContent.preset.preset, '900k');
      assert.ok(openDash.result.structuredContent.unlockStatus);
    } finally {
      await mcpClient.close();
    }
  } finally {
    sse?.close();
    await stopChild(sidecar.child);
    fs.rmSync(iso.root, { recursive: true, force: true });
  }
});

test('MCP App server JSON-RPC lifecycle, 17 tools, model-visible diagnostics, and HTTP 400 no-double-execution', async () => {
  const iso = createIsolatedEnv();
  const convId = 'conv-mcp-001';
  writeSampleTranscript(iso.appDataDir, convId, 128000);

  const client = startMcpClient(iso.env);
  try {
    const initRes = await client.request('initialize', {
      protocolVersion: '2026-01-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
    assert.equal(initRes.result.protocolVersion, '2026-01-26');
    assert.ok(initRes.result.capabilities.tools);

    const listRes = await client.request('tools/list', {});
    const tools = listRes.result.tools;
    assert.equal(tools.length, 17);

    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of ['app_customization_list', 'app_customization_inspect', 'app_customization_apply']) {
      assert.deepEqual(byName.get(name)._meta?.ui?.visibility, ['app'], `${name} must be app-only`);
    }
    for (const name of ['get_context_summary', 'get_token_usage', 'get_account_quota']) {
      assert.deepEqual(byName.get(name)._meta?.ui?.visibility, ['model', 'app'], `${name} must be model+app`);
    }
    assert.equal(Boolean(byName.get('app_get_tasks').inputSchema?.properties?.force), true);

    // Malformed JSON returns -32700 Parse error
    const parseErr = await client.sendRawLine('{broken json', true);
    assert.equal(parseErr.error.code, -32700);

    // app_customization_list succeeds
    const custList = await client.request('tools/call', {
      name: 'app_customization_list',
      arguments: {}
    });
    assert.notEqual(custList.result.isError, true);
    assert.ok(Array.isArray(custList.result.structuredContent.targets));
    assert.equal(custList.result.structuredContent.backupDir, path.resolve(iso.backupDir));

    // get_context_summary succeeds (and does not expose raw transcript paths)
    const ctxSum = await client.request('tools/call', {
      name: 'get_context_summary',
      arguments: { conversationId: convId }
    });
    assert.notEqual(ctxSum.result.isError, true);
    assert.equal(ctxSum.result.structuredContent.conversationId, convId);
    assert.equal(ctxSum.result.structuredContent.currentTotalContext, 128000);

    // get_account_quota returns sanitized output
    const quotaSum = await client.request('tools/call', {
      name: 'get_account_quota',
      arguments: {}
    });
    assert.notEqual(quotaSum.result.isError, true);
    assert.ok(quotaSum.result.structuredContent.quota);
    assert.ok(quotaSum.result.structuredContent.accounts);
    assert.equal('encrypted' in quotaSum.result.structuredContent.accounts, false);

    // Missing explicit session returns toolError without cross-session fallback
    const missingSession = await client.request('tools/call', {
      name: 'app_get_session_detail',
      arguments: { conversationId: 'does-not-exist' }
    });
    assert.equal(missingSession.result.isError, true);
  } finally {
    await client.close();
  }

  // Test callSidecarApiDetailed HTTP 400 prevents local double-execution in mcp-app-server.mjs
  let receivedReadCalls = 0;
  const mockSidecar = http.createServer((req, res) => {
    if (req.url === '/api/tasks/read' && req.method === 'POST') {
      receivedReadCalls += 1;
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Simulated Sidecar 400 rejection' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise((resolve) => mockSidecar.listen(0, '127.0.0.1', resolve));
  const mockAddr = mockSidecar.address();
  const runtimePath = path.join(iso.pluginDataDir, 'sidecar-runtime.json');
  fs.writeFileSync(
    runtimePath,
    JSON.stringify({ pid: process.pid, host: '127.0.0.1', port: mockAddr.port, token: 'mock-tok' }),
    'utf8'
  );

  const clientWithMock = startMcpClient(iso.env);
  try {
    const res = await clientWithMock.request('tools/call', {
      name: 'app_mark_task_read',
      arguments: { conversationId: 'should-not-write-locally', updateTimeMs: 123456 }
    });
    assert.equal(receivedReadCalls, 1);
    assert.equal(res.result.isError, true);
    assert.match(res.result.structuredContent.error, /Simulated Sidecar 400 rejection/);
    const dismissedPath = path.join(iso.pluginDataDir, 'dismissed-unread.json');
    assert.equal(fs.existsSync(dismissedPath), false, 'HTTP 400 from Sidecar must NOT fall back to local mutation');
  } finally {
    await clientWithMock.close();
    await new Promise((resolve) => mockSidecar.close(resolve));
    fs.rmSync(iso.root, { recursive: true, force: true });
  }
});

test('ext-apps-lite SDK enforces CSS custom props, deep-merges hostContext, handles progress, and cleans up close()', async () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const listeners = new Map();
  const setProps = [];

  globalThis.window = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type, fn) => {
      if (listeners.get(type) === fn) listeners.delete(type);
    }
  };
  globalThis.document = {
    documentElement: {
      style: {
        setProperty: (k, v) => setProps.push([k, v])
      },
      setAttribute: () => {}
    }
  };

  try {
    applyHostStyleVariables({
      '--accent': '#123456',
      display: 'none',
      'background-image': 'url(http://evil)'
    });
    assert.deepEqual(setProps, [['--accent', '#123456']]);

    const posted = [];
    const mockTarget = {
      postMessage: (msg) => {
        posted.push(msg);
        if (msg.method === 'ui/initialize') {
          queueMicrotask(() => {
            listeners.get('message')?.({
              source: mockTarget,
              data: {
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  hostCapabilities: {},
                  hostInfo: { name: 'mock', version: '1.0' },
                  hostContext: { theme: 'dark', styles: { variables: { '--a': '1', '--b': '2' } } }
                }
              }
            });
          });
        }
      }
    };

    const app = new App({ name: 'test', version: '1.0' }, {}, { autoResize: false });
    const progressEvents = [];
    app.onprogress = (p) => progressEvents.push(p);

    try {
      await app.connect(mockTarget, mockTarget);

      listeners.get('message')?.({
        source: mockTarget,
        data: {
          jsonrpc: '2.0',
          method: 'ui/notifications/host-context-changed',
          params: { styles: { variables: { '--b': '99', '--c': '3' } } }
        }
      });
      assert.deepEqual(app.getHostContext(), {
        theme: 'dark',
        styles: { variables: { '--a': '1', '--b': '99', '--c': '3' } }
      });

      const callPromise = app.callServerTool({ name: 'app_unlock_action', arguments: { action: 'unlock' } });
      const rpcReq = posted.find((m) => m.method === 'tools/call');
      assert.ok(rpcReq?.params?._meta?.progressToken !== undefined);

      listeners.get('message')?.({
        source: mockTarget,
        data: {
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { progressToken: rpcReq.params._meta.progressToken, progress: 50, total: 100, message: 'signing' }
        }
      });
      assert.equal(progressEvents.length, 1);
      assert.equal(progressEvents[0].progress, 50);

      listeners.get('message')?.({
        source: mockTarget,
        data: { jsonrpc: '2.0', id: rpcReq.id, result: { content: [], structuredContent: { ok: true } } }
      });
      const callRes = await callPromise;
      assert.equal(callRes.structuredContent.ok, true);

      app.close();
      const postedBefore = posted.length;
      app.notification({ method: 'ui/notifications/size-changed', params: { width: 100, height: 100 } });
      assert.equal(posted.length, postedBefore, 'notification after close() must be ignored');
    } finally {
      app.close();
    }
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('build-mcp-app preserves CSS strings, JS regexes, escapes closing tags, and compiles cleanly', () => {
  const cssOut = trimCssSafely(`
    /* strip me */
    .a { content: "/* keep me */</style>"; background: url("data:image/svg+xml,/*keep*/"); }
  `);
  assert.ok(!cssOut.includes('strip me'));
  assert.ok(cssOut.includes('/* keep me */'));
  assert.ok(!/<\/style/i.test(cssOut));

  const jsOut = sanitizeInlineScript(`
    const re = /<\\/script>/gi;
    const str = "</script>";
    const tpl = \`hello </script> \${1 + 2}\`;
  `);
  assert.ok(jsOut.includes('const re = /<\\/script>/gi;'), 'regex literal preserved');
  assert.ok(jsOut.includes('"<\\x2fscript>"'), 'string literal neutralized');
  assert.ok(jsOut.includes('`hello <\\x2fscript> ${1 + 2}`'), 'template literal neutralized');

  const sdkOut = prepareSdkBody(`
    export async function App() {}
    function helper() {}
    const applyDoc = () => {};
    export function applyHostStyleVariables() {}
    export { applyDoc as applyDocumentTheme };
  `);
  assert.ok(!/\bexport\b/.test(sdkOut));
  assert.ok(sdkOut.includes('const applyDocumentTheme = applyDoc;'));

  const html = buildDashboardHtml();
  assert.ok(html.includes('<!DOCTYPE html>'));
  assert.ok(!html.includes('/* __INLINE_CSS__ */'));
  assert.ok(!html.includes('/* __INLINE_JS__ */'));
});

test('MCP diagnostic tools & app_mark_task_read align analyzer/account-manager fields and bulk item keys', async () => {
  const iso = createIsolatedEnv();
  const convId = 'conv-diag-001';
  const logsDir = path.join(iso.appDataDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Inspect context', created_at: '2026-12-12T10:00:00Z' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'Gemini 4 Neon (Medium)', input_tokens: 90000, cache_read_tokens: 10000, output_tokens: 200, created_at: '2026-12-12T10:00:03Z' }),
    JSON.stringify({ step_index: 2, type: 'SYSTEM_MESSAGE', content: 'Resuming from a compaction checkpoint.', created_at: '2026-12-12T10:00:05Z' }),
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', model: 'Gemini 4 Neon (Medium)', input_tokens: 12000, cache_read_tokens: 4500, output_tokens: 300, created_at: '2026-12-12T10:00:08Z' })
  ].join('\n') + '\n', 'utf8');

  writeSampleConvDb(iso.appDataDir, convId, {
    model: 'Gemini 4 Neon (Medium)',
    input: 12000,
    output: 300,
    cached: 4500,
    ttftSec: 1,
    streamSec: 2,
    bodyTokens: 150
  });

  // Seed vault + live disk quota cache in iso.pluginDataDir
  const prevPluginDir = process.env.AGY_CONTEXT_PLUGIN_DATA_DIR;
  const prevTestMode = process.env.AGY_CONTEXT_TEST_MODE;
  process.env.AGY_CONTEXT_PLUGIN_DATA_DIR = iso.pluginDataDir;
  process.env.AGY_CONTEXT_TEST_MODE = '1';
  const futureIso = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
  const weeklyIso = new Date(Date.now() + 5 * 86400 * 1000).toISOString();
  let aliceId = '';
  try {
    clearQuotaCache();
    clearPendingSwitchState();
    const mockCred = (tok) => ({
      platform: process.platform,
      supported: true,
      read: () => ({ found: true, targetName: 'gemini:antigravity', userName: 'antigravity', schemaKey: 'account', persist: 2, blobBase64: Buffer.from(tok, 'utf8').toString('base64') }),
      write: () => ({ written: true })
    });
    const capA = captureCurrentAccountSnapshot({
      account: { email: 'alice@example.com', name: 'Alice', planName: 'Google AI Ultra', planTier: 'ULTRA' },
      quotaGroups: [
        { key: 'gemini', title: 'Gemini Models', fiveHour: { remainingPercent: 80, resetTime: futureIso, isExhausted: false }, weekly: { remainingPercent: 95, resetTime: weeklyIso, isExhausted: false } },
        { key: 'claude_gpt', title: 'Claude and GPT models', fiveHour: { remainingPercent: 100, resetTime: futureIso, isExhausted: false }, weekly: { remainingPercent: 0, resetTime: weeklyIso, isExhausted: true } }
      ],
      summary: { minRemainingPercent: 0, exhaustedCount: 1 }
    }, { credAdapter: mockCred('tok-alice'), preferDpapi: false });
    aliceId = capA.account.id;
    captureCurrentAccountSnapshot({
      account: { email: 'bob@example.com', name: 'Bob', planName: 'Google AI Pro', planTier: 'PRO' },
      quotaGroups: [
        { key: 'gemini', title: 'Gemini Models', fiveHour: { remainingPercent: 55, resetTime: futureIso, isExhausted: false }, weekly: { remainingPercent: 60, resetTime: weeklyIso, isExhausted: false } }
      ],
      summary: { minRemainingPercent: 55, exhaustedCount: 0 }
    }, { credAdapter: mockCred('tok-bob'), preferDpapi: false });

    writeLiveQuotaCache({
      available: true,
      fetchedAt: new Date().toISOString(),
      quotaSource: 'summary_rpc',
      hasWeeklyData: true,
      account: { email: 'alice@example.com', name: 'Alice', planName: 'Google AI Ultra', planTier: 'ULTRA' },
      quotaGroups: [
        { key: 'gemini', title: 'Gemini Models', fiveHour: { remainingPercent: 80, resetTime: futureIso, isExhausted: false }, weekly: { remainingPercent: 95, resetTime: weeklyIso, isExhausted: false } },
        { key: 'claude_gpt', title: 'Claude and GPT models', fiveHour: { remainingPercent: 100, resetTime: futureIso, isExhausted: false }, weekly: { remainingPercent: 0, resetTime: weeklyIso, isExhausted: true } }
      ],
      summary: { minRemainingPercent: 0, exhaustedCount: 1 }
    }, iso.pluginDataDir);
  } finally {
    clearQuotaCache();
    clearPendingSwitchState();
    if (prevPluginDir === undefined) delete process.env.AGY_CONTEXT_PLUGIN_DATA_DIR;
    else process.env.AGY_CONTEXT_PLUGIN_DATA_DIR = prevPluginDir;
    if (prevTestMode === undefined) delete process.env.AGY_CONTEXT_TEST_MODE;
    else process.env.AGY_CONTEXT_TEST_MODE = prevTestMode;
  }

  const clientEnv = {
    ...iso.env,
    ANTIGRAVITY_LS_ADDRESS: '',
    ANTIGRAVITY_CSRF_TOKEN: ''
  };
  const client = startMcpClient(clientEnv);
  try {
    await client.request('initialize', {
      protocolVersion: '2026-01-26',
      capabilities: {},
      clientInfo: { name: 'diag-test', version: '1.0.0' }
    });

    // 0. app_mark_task_read schema allows both id and conversationId
    const listRes = await client.request('tools/list', {});
    const markReadTool = listRes.result.tools.find(t => t.name === 'app_mark_task_read');
    const itemProps = markReadTool?.inputSchema?.properties?.items?.items?.properties || {};
    assert.ok(itemProps.id, 'items schema must allow id');
    assert.ok(itemProps.conversationId, 'items schema must allow conversationId');

    // 1. get_context_summary aligns model and analyzeSessionPerformance fields
    const ctxRes = await client.request('tools/call', {
      name: 'get_context_summary',
      arguments: { conversationId: convId }
    });
    assert.notEqual(ctxRes.result.isError, true);
    const ctx = ctxRes.result.structuredContent;
    assert.equal(ctx.model, 'Gemini 4 Neon (Medium)');
    assert.ok(ctx.performance, 'performance must be populated from session db');
    assert.equal(ctx.performance.avgLatencySec, 3);
    assert.equal(ctx.performance.avgThroughputTps, 75);
    assert.equal(ctx.performance.compactionCount, 1);

    // 2. get_token_usage parses comma-formatted analyzer strings & maps costEstimate
    const tokRes = await client.request('tools/call', {
      name: 'get_token_usage',
      arguments: { range: 'today' }
    });
    assert.notEqual(tokRes.result.isError, true);
    const tok = tokRes.result.structuredContent;
    assert.ok(tok.cost && typeof tok.cost.formatted === 'string' && tok.cost.raw > 0);
    assert.match(String(tok.requests || ''), /1/);
    const neon = tok.models.find(m => m.model === 'Gemini 4 Neon (Medium)');
    assert.ok(neon, 'model breakdown must include Gemini 4 Neon (Medium)');
    assert.equal(neon.totalTokens, 16800);
    assert.equal(neon.inputTokens, 12000);
    assert.equal(neon.outputTokens, 300);
    assert.equal(neon.cachedTokens, 4500);
    assert.equal(neon.requests, 1);
    assert.equal(neon.isPriced, true);
    assert.equal(typeof neon.cost, 'number');
    assert.ok(neon.cost > 0);

    // 3. get_account_quota maps disk-cache stale, quotaSource, planName, quotaGroups, and saved accounts
    const quotaRes = await client.request('tools/call', {
      name: 'get_account_quota',
      arguments: {}
    });
    assert.notEqual(quotaRes.result.isError, true);
    const qData = quotaRes.result.structuredContent;
    assert.equal(qData.quota.available, true);
    assert.equal(qData.quota.stale, true);
    assert.equal(qData.quota.source, 'summary_rpc');
    assert.equal(qData.quota.account.email, 'alice@example.com');
    assert.equal(qData.quota.account.tier, 'Google AI Ultra');
    assert.equal(qData.quota.groups.length, 2);
    assert.equal(qData.quota.groups[0].id, 'gemini');
    assert.equal(qData.quota.groups[0].label, 'Gemini Models');
    assert.equal(qData.quota.groups[0].remainingPercent, 80);
    assert.equal(qData.quota.groups[0].cappedByWeekly, false);
    assert.equal(qData.quota.groups[1].id, 'claude_gpt');
    assert.equal(qData.quota.groups[1].remainingPercent, 0);
    assert.equal(qData.quota.groups[1].cappedByWeekly, true);
    assert.equal(qData.accounts.activeAccountId, aliceId);
    assert.equal(qData.accounts.count, 2);
    const savedAlice = qData.accounts.list.find(a => a.email === 'alice@example.com');
    const savedBob = qData.accounts.list.find(a => a.email === 'bob@example.com');
    assert.equal(savedAlice?.tier, 'Google AI Ultra');
    assert.equal(savedAlice?.minQuotaPercent, 0);
    assert.equal(savedBob?.tier, 'Google AI Pro');
    assert.equal(savedBob?.minQuotaPercent, 55);

    // 4. app_mark_task_read bulk items supports both { conversationId } and { id }
    const markRes = await client.request('tools/call', {
      name: 'app_mark_task_read',
      arguments: {
        all: true,
        items: [
          { conversationId: 'conv-bulk-cid', updateTimeMs: 333000 },
          { id: 'conv-bulk-id', updateTimeMs: 444000 }
        ]
      }
    });
    assert.notEqual(markRes.result.isError, true);
    assert.equal(markRes.result.structuredContent.success, true);
    assert.equal(markRes.result.structuredContent.count, 2);
    const dismissed = JSON.parse(fs.readFileSync(path.join(iso.pluginDataDir, 'dismissed-unread.json'), 'utf8'));
    assert.equal(dismissed['conv-bulk-cid'], 333000);
    assert.equal(dismissed['conv-bulk-id'], 444000);
  } finally {
    await client.close();
  }

  // 5. Verify bridged get_account_quota & app_mark_task_read with mock Sidecar
  const bridgedReadBodies = [];
  const mockSidecar = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.url?.startsWith('/api/accounts-bundle')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          quota: {
            available: true,
            fromDiskCache: false,
            quotaSource: 'user_status_embedded',
            account: { email: 'live@example.com', planName: 'Google AI Pro', planTier: 'PRO' },
            quotaGroups: [
              { key: 'gemini', title: 'Gemini Models', fiveHour: { remainingPercent: 72, resetTime: futureIso, isExhausted: false }, weekly: { remainingPercent: 88, resetTime: weeklyIso, isExhausted: false } }
            ]
          },
          accounts: {
            accounts: [
              { id: 'acc-live', email: 'live@example.com', alias: 'Live', isCurrent: true, planName: 'Google AI Pro', effectiveQuota: { minRemainingPercent: 72 } }
            ]
          }
        }));
        return;
      }
      if (req.url === '/api/tasks/read' && req.method === 'POST') {
        bridgedReadBodies.push(JSON.parse(bodyStr));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, count: 2 }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });
  });

  await new Promise(r => mockSidecar.listen(0, '127.0.0.1', r));
  const mockAddr = mockSidecar.address();
  fs.writeFileSync(
    path.join(iso.pluginDataDir, 'sidecar-runtime.json'),
    JSON.stringify({ pid: process.pid, host: '127.0.0.1', port: mockAddr.port, token: 'mock-tok' }),
    'utf8'
  );

  const bridgedClient = startMcpClient(clientEnv);
  try {
    const liveQuota = await bridgedClient.request('tools/call', {
      name: 'get_account_quota',
      arguments: { force: true }
    });
    assert.notEqual(liveQuota.result.isError, true);
    const lq = liveQuota.result.structuredContent;
    assert.equal(lq.quota.stale, false);
    assert.equal(lq.quota.source, 'user_status_embedded');
    assert.equal(lq.quota.account.tier, 'Google AI Pro');
    assert.equal(lq.quota.groups[0].id, 'gemini');
    assert.equal(lq.quota.groups[0].remainingPercent, 72);
    assert.equal(lq.accounts.activeAccountId, 'acc-live');
    assert.equal(lq.accounts.list[0].tier, 'Google AI Pro');
    assert.equal(lq.accounts.list[0].minQuotaPercent, 72);

    const bridgedMark = await bridgedClient.request('tools/call', {
      name: 'app_mark_task_read',
      arguments: {
        all: true,
        items: [
          { conversationId: 'sidecar-cid', updateTimeMs: 555000, extraFlag: true },
          { id: 'sidecar-id', updateTimeMs: 666000 }
        ]
      }
    });
    assert.notEqual(bridgedMark.result.isError, true);
    assert.equal(bridgedReadBodies.length, 1);
    assert.deepEqual(bridgedReadBodies[0], {
      all: true,
      items: [
        { conversationId: 'sidecar-cid', updateTimeMs: 555000, extraFlag: true },
        { id: 'sidecar-id', updateTimeMs: 666000 }
      ]
    });
  } finally {
    await bridgedClient.close();
    await new Promise(r => mockSidecar.close(r));
    fs.rmSync(iso.root, { recursive: true, force: true });
  }
});
