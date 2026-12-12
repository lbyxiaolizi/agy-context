import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import {
  analyzeTranscript,
  analyzeSessionPerformance,
  getModelPricing,
  resolveTranscriptPath,
  applyPresetToOverview,
  scanNativeStatsJs,
  runNativeStatsScan,
  flushDiskTokenIndexSync,
  getCachedSessionCostMap,
  fetchOfficialContextUsage
} from './context-analyzer.mjs';
import {
  getVaultDir,
  getOutgoingBackupPath,
  encryptCredentialBlob,
  decryptCredentialBlob,
  captureCurrentAccountSnapshot,
  switchAccount,
  switchAccountAsync,
  buildQuotaGroupsFromModels,
  clearQuotaCache,
  clearPendingSwitchState
} from './account-manager.mjs';
import {
  extractTaskProgress,
  getTaskMonitorData,
  markTaskRead,
  markAllTasksRead,
  markAllTasksReadAsync,
  getActivityHeatmapAsync
} from './task-monitor.mjs';
import {
  getSidecarRuntimePath,
  markPendingMcpRefresh,
  hasPendingMcpRefresh,
  clearPendingMcpRefresh,
  writeSidecarRuntime,
  removeSidecarRuntime,
  readSidecarRuntime,
  callSidecarApi,
  callSidecarApiDetailed
} from './sidecar-bridge.mjs';
import {
  getGoogleFontsCachePath,
  readCachedGoogleFontsCss,
  refreshGoogleFontsCssAsync,
  getGoogleFontsCssForHtml,
  clearFontCacheState
} from './font-cache.mjs';
import { GITHUB_REPO } from './updater.mjs';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

async function withEnv(overrides, fn) {
  const keys = Object.keys(overrides);
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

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

function pbString(fieldNum, str) {
  return pbBytes(fieldNum, Buffer.from(str, 'utf8'));
}

function buildGenMetadataBlob({ model = 'Gemini 4 Neon (Medium)', input = 1000, output = 200, cached = 500, ts = 1764000000, ttftSec = 1, streamSec = 2, bodyTokens = 150 } = {}) {
  const usage = Buffer.concat([
    pbVarint(1, 0),
    pbVarint(2, input),
    pbVarint(3, output),
    pbVarint(5, cached),
    pbVarint(10, bodyTokens)
  ]);
  const timing = pbBytes(4, pbVarint(1, ts));
  const dur1 = pbVarint(1, ttftSec);
  const dur2 = pbVarint(1, streamSec);
  const wrapped = Buffer.concat([
    pbBytes(4, usage),
    pbBytes(9, timing),
    pbBytes(11, dur1),
    pbBytes(12, dur2),
    pbString(19, model)
  ]);
  return pbBytes(1, wrapped);
}

function buildStepMetaBlob(ts) {
  return pbBytes(1, pbVarint(1, ts));
}

function buildStepPayloadBlob(text = 'Done') {
  const resp = Buffer.concat([
    pbString(1, text),
    pbVarint(12, 2)
  ]);
  return pbBytes(20, resp);
}

function createConvDb(dbPath, stepsRows, genRows) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);');
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    const insStep = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, 15, ?, ?, ?)');
    for (const s of stepsRows) {
      insStep.run(s.idx, s.status ?? 3, s.metadata ?? null, s.payload ?? null);
    }
    const insGen = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
    for (const g of genRows) {
      insGen.run(g.idx, g.data ?? null);
    }
  } finally {
    db.close();
  }
}

test('analyzeTranscript records per-turn cache_hit_ratio and cumulative avgCacheHitRatio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-context-analyzer-'));
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const entries = [
    { step_index: 0, type: 'USER_INPUT', content: 'Hello', created_at: '2026-11-24T00:00:00Z' },
    { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 0, output_tokens: 200, content: 'Hi', created_at: '2026-11-24T00:00:05Z' },
    { step_index: 2, type: 'USER_INPUT', content: 'Check cache', created_at: '2026-11-24T00:00:10Z' },
    { step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 3000, cache_read_tokens: 12000, output_tokens: 300, content: 'Done', created_at: '2026-11-24T00:00:15Z' },
    { step_index: 4, type: 'USER_INPUT', content: 'Next turn', created_at: '2026-11-24T00:00:20Z' },
    { step_index: 5, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 10000, output_tokens: 100, content: 'Half', created_at: '2026-11-24T00:00:25Z' },
    { step_index: 6, type: 'PLANNER_RESPONSE', input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, content: '', created_at: '2026-11-24T00:00:30Z' }
  ];
  fs.writeFileSync(transcriptPath, entries.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');

  try {
    const result = await analyzeTranscript(transcriptPath, { conversationId: 'test-conv-cache' });
    assert.equal(result.timeline.length, 4);
    assert.deepEqual(
      result.timeline.map(t => ({ turn: t.turn, total: t.total_context, ratio: t.cache_hit_ratio })),
      [
        { turn: 1, total: 10000, ratio: 0 },
        { turn: 2, total: 15000, ratio: 80 },
        { turn: 3, total: 20000, ratio: 50 },
        { turn: 4, total: 0, ratio: 0 }
      ]
    );
    assert.equal(result.overview.cacheHitRatio, 0);
    assert.equal(result.overview.avgCacheHitRatio, 48.9);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getModelPricing supports Gemini 4 Neon and calibrated GPT-OSS 120B rates', () => {
  assert.deepEqual(getModelPricing('Gemini 4 Neon (Medium)'), { input: 3.00, output: 15.00, cached: 0.15 });
  assert.deepEqual(getModelPricing('GPT-OSS 120B (Medium)'), { input: 0.15, output: 0.60, cached: 0.075 });
});

test('analyzeTranscript detects SYSTEM_MESSAGE and TOKEN_DROP compactions alongside cache_hit_ratio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-context-compaction-'));
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const entries = [
    { step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 80000, cache_read_tokens: 0, output_tokens: 200, created_at: '2026-11-24T01:00:00Z' },
    { step_index: 1, type: 'SYSTEM_MESSAGE', content: 'Resuming from a compaction checkpoint.', created_at: '2026-11-24T01:00:10Z' },
    { step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 20000, output_tokens: 150, created_at: '2026-11-24T01:00:20Z' },
    { step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 90000, output_tokens: 150, created_at: '2026-11-24T01:00:30Z' },
    { step_index: 4, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 15000, output_tokens: 100, created_at: '2026-11-24T01:00:40Z' }
  ];
  fs.writeFileSync(transcriptPath, entries.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');

  try {
    const result = await analyzeTranscript(transcriptPath, { conversationId: 'test-conv-compact' });
    assert.equal(result.compactions.length, 2);
    assert.equal(result.compactions[0].source, 'SYSTEM_MESSAGE');
    assert.equal(result.compactions[0].before_tokens, 80000);
    assert.equal(result.compactions[0].after_tokens, 30000);
    assert.equal(result.compactions[0].saved_tokens, 50000);
    assert.equal(result.compactions[1].source, 'TOKEN_DROP');
    assert.equal(result.compactions[1].before_tokens, 100000);
    assert.equal(result.compactions[1].after_tokens, 20000);
    assert.equal(result.compactions[1].saved_tokens, 80000);
    assert.deepEqual(result.timeline.map(t => t.cache_hit_ratio), [0, 66.7, 90, 75]);
    assert.equal(result.overview.avgCacheHitRatio, 54.3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('update checker and plugin.json point to lbyxiaolizi/agy-context at v26.5.1', () => {
  assert.equal(GITHUB_REPO, 'lbyxiaolizi/agy-context');
  const pluginMeta = JSON.parse(fs.readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
  assert.equal(pluginMeta.version, '26.5.1');
  assert.equal(pluginMeta.homepage, 'https://github.com/lbyxiaolizi/agy-context');
  assert.equal(pluginMeta.repository, 'https://github.com/lbyxiaolizi/agy-context');
});

test('analyzeTranscript coexists model_switched, phase, same_model_gap_seconds with cache_hit_ratio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-context-switch-'));
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const entries = [
    { step_index: 0, type: 'SYSTEM_MESSAGE', content: 'Plan mode is on.', created_at: '2026-12-01T10:00:00Z' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'Claude Opus 4.6 (Thinking)',
      input_tokens: 10000,
      cache_read_tokens: 0,
      output_tokens: 100,
      tool_calls: [{ name: 'exit_plan_mode', args: {} }],
      created_at: '2026-12-01T10:00:10Z'
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      model: 'Gemini 4 Neon (High)',
      input_tokens: 12000,
      cache_read_tokens: 0,
      output_tokens: 150,
      created_at: '2026-12-01T10:00:40Z'
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      model: 'Gemini 4 Neon (High)',
      input_tokens: 2000,
      cache_read_tokens: 13000,
      output_tokens: 80,
      created_at: '2026-12-01T10:01:25Z'
    }
  ];
  fs.writeFileSync(transcriptPath, entries.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');

  try {
    const result = await analyzeTranscript(transcriptPath, { conversationId: 'test-conv-switch' });
    assert.equal(result.timeline.length, 3);
    assert.equal(result.timeline[0].phase, 'plan');
    assert.equal(result.timeline[0].cache_hit_ratio, 0);

    assert.equal(result.timeline[1].model_switched, true);
    assert.equal(result.timeline[1].prev_model, 'Claude Opus 4.6 (Thinking)');
    assert.equal(result.timeline[1].phase, 'exec');
    assert.equal(result.timeline[1].prev_turn_gap_seconds, 30);
    assert.equal(result.timeline[1].cache_hit_ratio, 0);

    assert.equal(result.timeline[2].same_model_prev_turn, 2);
    assert.equal(result.timeline[2].same_model_gap_seconds, 45);
    assert.equal(result.timeline[2].cache_hit_ratio, 86.7);
    assert.equal(result.overview.cacheHitRatio, 86.7);
    assert.equal(result.overview.avgCacheHitRatio, 35.1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createSyntheticPeServerFixture() {
  const buf = Buffer.alloc(0x5000);
  const imageBase = 0x140000000n;
  buf.write('MZ', 0);
  buf.writeUInt32LE(0x80, 0x3c);
  buf.write('PE\0\0', 0x80);
  buf.writeUInt16LE(0x8664, 0x84);
  buf.writeUInt16LE(2, 0x86);
  buf.writeUInt16LE(240, 0x94);
  buf.writeUInt16LE(0x20b, 0x98);
  buf.writeBigUInt64LE(imageBase, 0xb0);

  const sec0 = 0x80 + 24 + 240;
  buf.write('.text\0\0\0', sec0);
  buf.writeUInt32LE(0x1000, sec0 + 8);
  buf.writeUInt32LE(0x1000, sec0 + 12);
  buf.writeUInt32LE(0x1000, sec0 + 16);
  buf.writeUInt32LE(0x1000, sec0 + 20);
  buf.writeUInt32LE(0x60000020, sec0 + 36);

  const sec1 = sec0 + 40;
  buf.write('.rdata\0\0', sec1);
  buf.writeUInt32LE(0x3000, sec1 + 8);
  buf.writeUInt32LE(0x2000, sec1 + 12);
  buf.writeUInt32LE(0x3000, sec1 + 16);
  buf.writeUInt32LE(0x2000, sec1 + 20);
  buf.writeUInt32LE(0x40000040, sec1 + 36);

  // Code: Gate 3A (0x1000..0x1080), selectCheckpointExperimentKey (0x1080..0x10c0), Gate 3B (0x1100..0x1180)
  Buffer.from('8b54244c81fa00e80300be00e803000f42f289742450', 'hex').copy(buf, 0x1000);
  buf[0x1080] = 0xc3;
  const disp = Buffer.alloc(4);
  disp.writeInt32LE(0x1080 - (0x1110 + 5), 0);
  Buffer.from('e8' + disp.toString('hex') + '4885c084c07512b801000000c3', 'hex').copy(buf, 0x1110);

  // Go pclntab (go 1.24 / x64 ptrSize=8, minLC=1) at 0x2000
  const funcs = [
    { name: 'google3/third_party/jetski/cortex/utils/utils.GetCheckpointConfig', startOff: 0x1000, endOff: 0x1080 },
    { name: 'google3/third_party/jetski/cortex/config/config.selectCheckpointExperimentKey', startOff: 0x1080, endOff: 0x10c0 },
    { name: 'google3/third_party/jetski/cortex/config/config.applyFeatureProviderCheckpointOverrideConfig', startOff: 0x1100, endOff: 0x1180 }
  ];
  const pcl = 0x2000;
  Buffer.from('f1ffffff00000108', 'hex').copy(buf, pcl);
  [BigInt(funcs.length), 0n, imageBase + 0x1000n, 72n, 0n, 0n, 0n, 0x400n].forEach((n, i) => {
    buf.writeBigUInt64LE(n, pcl + 8 + i * 8);
  });
  let nameCur = 0;
  const recBase = (funcs.length + 1) * 8;
  funcs.forEach((fn, i) => {
    const startPc = fn.startOff - 0x1000;
    const funcoff = recBase + i * 8;
    buf.writeUInt32LE(startPc, pcl + 0x400 + i * 8);
    buf.writeUInt32LE(funcoff, pcl + 0x400 + i * 8 + 4);
    buf.writeUInt32LE(startPc, pcl + 0x400 + funcoff);
    buf.writeInt32LE(nameCur, pcl + 0x400 + funcoff + 4);
    buf.write(fn.name + '\0', pcl + 72 + nameCur);
    nameCur += fn.name.length + 1;
  });
  buf.writeUInt32LE(funcs[funcs.length - 1].endOff - 0x1000, pcl + 0x400 + funcs.length * 8);

  // embed.FS identity.tmpl at 0x3000 with table entry at 0x3800
  const tmplPrefix = 'google3/third_party/jetski/prompt/template_provider/templates/system_prompts/';
  const idName = tmplPrefix + 'identity.tmpl';
  buf.write(idName, 0x3000);
  buf.fill(' ', 0x4000, 0x4080);
  buf.write('Original identity.tmpl', 0x4000);
  [imageBase + 0x3000n, BigInt(idName.length), imageBase + 0x4000n, 128n].forEach((n, j) => {
    buf.writeBigUInt64LE(n, 0x3800 + j * 8);
  });

  return buf;
}

test('context-unlocker supports presets (including dynamic) and isolated binary status/unlock/restore', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-context-unlocker-'));
  const binPath = path.join(tmpRoot, 'language_server.exe');
  const pluginDataDir = path.join(tmpRoot, 'plugin_data');
  const backupDir = path.join(tmpRoot, 'backups');
  const configDir = path.join(tmpRoot, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ theme: 'dark' }), 'utf8');
  const origBytes = createSyntheticPeServerFixture();
  fs.writeFileSync(binPath, origBytes);

  const envKeys = ['AGY_CONTEXT_BINARY', 'AGY_CONTEXT_PLUGIN_DATA_DIR', 'AGY_CONTEXT_BACKUP_DIR', 'AGY_CONTEXT_CONFIG_DIR'];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.AGY_CONTEXT_BINARY = binPath;
  process.env.AGY_CONTEXT_PLUGIN_DATA_DIR = pluginDataDir;
  process.env.AGY_CONTEXT_BACKUP_DIR = backupDir;
  process.env.AGY_CONTEXT_CONFIG_DIR = configDir;

  try {
    const unlocker = await import('./context-unlocker.mjs');
    const customSvc = await import('./customization-service.mjs');
    unlocker.clearUnlockCaches();
    customSvc.resetTargetDiscoveryCache();

    assert.deepEqual(unlocker.getSavedPreset(), { preset: '512k', targetLimit: 512000 });

    const savedDyn = unlocker.savePreset('dynamic');
    assert.deepEqual(savedDyn, { preset: 'dynamic', targetLimit: null, syncedCli: true });
    assert.deepEqual(unlocker.getSavedPreset(), { preset: 'dynamic', targetLimit: null });
    assert.equal(JSON.parse(fs.readFileSync(path.join(configDir, 'config.json'), 'utf8')).contextWindow, '');

    const beforeStatus = await unlocker.getOverallUnlockStatus({ forceRefresh: true });
    assert.equal(beforeStatus.activePreset, 'dynamic');
    assert.equal(beforeStatus.targetLimit, null);
    assert.equal(beforeStatus.desktop, null);
    const customBefore = beforeStatus.targets?.find((t) => t.targetId === 'custom');
    assert.equal(customBefore?.exists, true);
    assert.equal(customBefore?.supported, true);
    assert.equal(customBefore?.isUnlocked, false);
    assert.equal(customBefore?.isOfficialUnpatched, true);

    const applied = await unlocker.applyUnlock('custom');
    assert.equal(applied.success, true);

    const unlockedStatus = await unlocker.getOverallUnlockStatus({ forceRefresh: true });
    const customUnlocked = unlockedStatus.targets?.find((t) => t.targetId === 'custom');
    assert.equal(customUnlocked?.isUnlocked, true);
    assert.equal(customUnlocked?.mode, 'dynamic');
    assert.equal(customUnlocked?.hasBackup, true);

    const restored = await unlocker.restoreOriginal('custom');
    assert.equal(restored.success, true);
    assert.equal(Buffer.compare(fs.readFileSync(binPath), origBytes), 0);
    assert.deepEqual(unlocker.getSavedPreset(), { preset: '256k', targetLimit: 256000 });
  } finally {
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    const unlocker = await import('./context-unlocker.mjs');
    unlocker.clearUnlockCaches();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('resolveTranscriptPath never falls back across sessions and extractConversationId ignores ancestor brain dir', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-resolve-'));
  const appDir = path.join(root, 'brain', 'ancestor-proj', 'app-data');
  const convDir = path.join(appDir, 'brain', 'conv-real-123', '.system_generated', 'logs');
  fs.mkdirSync(convDir, { recursive: true });
  const tPath = path.join(convDir, 'transcript.jsonl');
  fs.writeFileSync(tPath, JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 100, output_tokens: 10 }) + '\n', 'utf8');

  const outsideDir = path.join(root, 'brain', 'not-a-conv');
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsidePath = path.join(outsideDir, 'transcript.jsonl');
  fs.writeFileSync(outsidePath, JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 100, output_tokens: 10 }) + '\n', 'utf8');

  try {
    await withEnv({ ANTIGRAVITY_APP_DATA_DIR: appDir, ANTIGRAVITY_CONVERSATION_ID: '' }, async () => {
      assert.equal(resolveTranscriptPath('missing-id'), null);
      assert.equal(resolveTranscriptPath('../escape'), null);
      assert.equal(resolveTranscriptPath('conv-real-123'), tPath);
      assert.equal(resolveTranscriptPath(''), tPath);

      const parsed = await analyzeTranscript(tPath);
      assert.equal(parsed.meta.conversationId, 'conv-real-123');

      const parsedOutside = await analyzeTranscript(outsidePath);
      assert.equal(parsedOutside.meta.conversationId, '');
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('applyPresetToOverview atomically updates preset, effectiveLimit, usagePercent, and remainingTokens', () => {
  const ov = { currentTotalContext: 128000, modelLimit: 256000, usagePercent: 50, remainingTokens: 128000, healthStatus: '良好', healthLevel: 'info' };
  const out = applyPresetToOverview(ov, { preset: '512k', targetLimit: 512000 });
  assert.equal(out, ov);
  assert.equal(ov.activePreset, '512k');
  assert.equal(ov.targetLimit, 512000);
  assert.equal(ov.effectiveLimit, 512000);
  assert.equal(ov.usagePercent, 25);
  assert.equal(ov.remainingTokens, 384000);

  applyPresetToOverview(ov, { preset: 'dynamic', targetLimit: null });
  assert.equal(ov.activePreset, 'dynamic');
  assert.equal(ov.targetLimit, null);
  assert.equal(ov.effectiveLimit, 512000);
});

test('transcript_fallback bills all turns/models, tracks cacheCreationTokens & unpricedCount, merges compactions, and keeps exec phase on USER_INPUT', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fallback-'));
  const appDir = path.join(root, 'app');
  const pluginDir = path.join(root, 'plugin');
  fs.mkdirSync(appDir, { recursive: true });
  const tPath = path.join(root, 'transcript.jsonl');
  const entries = [
    { step_index: 0, type: 'SYSTEM_MESSAGE', content: 'Plan mode is off. this turn runs on the execution model.', created_at: '2026-12-01T00:00:00Z' },
    { step_index: 1, type: 'USER_INPUT', content: 'Continue implementing', created_at: '2026-12-01T00:00:01Z' },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      model: 'Claude Opus 4.6 (Thinking)',
      input_tokens: 1000000,
      cache_read_tokens: 2000000,
      cache_creation_tokens: 500000,
      output_tokens: 100000,
      created_at: '2026-12-01T00:00:05Z'
    },
    { step_index: 3, type: 'CHECKPOINT', content: 'Checkpoint', created_at: '2026-12-01T00:00:08Z' },
    { step_index: 4, type: 'SYSTEM_MESSAGE', content: 'Resuming from a compaction checkpoint.', created_at: '2026-12-01T00:00:09Z' },
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      model: 'Gemini 4 Neon (Medium)',
      input_tokens: 100000,
      cache_read_tokens: 100000,
      output_tokens: 50000,
      created_at: '2026-12-01T00:00:12Z'
    },
    {
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      model: 'Custom-Unpriced-Model-X',
      input_tokens: 150000,
      cache_read_tokens: 50000,
      output_tokens: 250,
      created_at: '2026-12-01T00:00:15Z'
    }
  ];
  fs.writeFileSync(tPath, entries.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');

  try {
    await withEnv({ ANTIGRAVITY_APP_DATA_DIR: appDir, AGY_CONTEXT_PLUGIN_DATA_DIR: pluginDir }, async () => {
      // Test custom pricing override beats deprecated filter & defaults missing fields to 0
      fs.writeFileSync(path.join(appDir, 'pricing_config.json'), JSON.stringify({
        rates: { 'gemini-1.5-pro': { input: 2.5 } }
      }), 'utf8');
      assert.deepEqual(getModelPricing('gemini-1.5-pro'), { input: 2.5, output: 0, cached: 0 });

      const res = await analyzeTranscript(tPath, { conversationId: 'no-db-conv-1' });
      assert.equal(res.timeline[0].phase, 'exec');
      assert.equal(res.compactions.length, 1);
      assert.equal(res.compactions[0].before_tokens, 3500000);
      assert.equal(res.compactions[0].after_tokens, 200000);
      assert.equal(res.compactions[0].saved_tokens, 3300000);

      assert.equal(res.cost.source, 'transcript_fallback');
      // Opus 4.6: 1M*5 + 2M*0.5 + 0.5M*5 + 0.1M*25 = 5 + 1 + 2.5 + 2.5 = 11.00
      // Neon: 0.1M*3 + 0.1M*0.15 + 0.05M*15 = 0.3 + 0.015 + 0.75 = 1.065
      // Total = 12.065
      assert.ok(Math.abs(res.cost.total - 12.065) < 1e-6, `Expected 12.065, got ${res.cost.total}`);
      assert.equal(res.cost.totalCacheCreationTokens, 500000);
      assert.equal(res.cost.unpricedCount, 1);
      assert.equal(res.cost.unpricedTokens, 200250);
      assert.equal(res.overview.unpricedCount, 1);
      assert.equal(res.overview.unpricedTokens, 200250);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Disk Index v3 retains >512 newest DBs, supports incremental updates/archived swaps, and fixes lastNativeIncludesOlder', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lru-'));
  const appDir = path.join(root, 'app');
  const pluginDir = path.join(root, 'plugin');
  const convDir = path.join(appDir, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(pluginDir, { recursive: true });
  if (process.platform !== 'win32') fs.chmodSync(pluginDir, 0o755);

  const nowSec = Math.floor(Date.now() / 1000);
  // Create 525 DBs: db-0000 is oldest, db-0524 is newest
  const dbCount = 525;
  const blobOld = buildGenMetadataBlob({ model: 'Gemini 4 Neon (Medium)', input: 100000, output: 10000, cached: 0, ts: nowSec - 60 });
  const db = new DatabaseSync(':memory:');
  db.close();

  for (let i = 0; i < dbCount; i++) {
    const id = `conv-${String(i).padStart(4, '0')}`;
    const p = path.join(convDir, `${id}.db`);
    createConvDb(
      p,
      [{ idx: 1, status: 3, metadata: buildStepMetaBlob(nowSec - 60), payload: buildStepPayloadBlob() }],
      [{ idx: 0, data: blobOld }]
    );
    const t = new Date((nowSec - (dbCount - i) * 10) * 1000);
    fs.utimesSync(p, t, t);
  }

  try {
    await withEnv({ ANTIGRAVITY_APP_DATA_DIR: appDir, AGY_CONTEXT_PLUGIN_DATA_DIR: pluginDir }, async () => {
      const scanRes = scanNativeStatsJs({ includeOlderHistory: true });
      assert.equal(scanRes.databases_scanned, dbCount);
      flushDiskTokenIndexSync();

      const indexPath = path.join(pluginDir, 'token-index.v1.json');
      assert.equal(fs.existsSync(indexPath), true);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(pluginDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(indexPath).mode & 0o777, 0o600);
      }
      const idxJson = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      assert.equal(idxJson.version, 3);
      const newestPath = path.join(convDir, `conv-${String(dbCount - 1).padStart(4, '0')}.db`);
      assert.ok(Object.prototype.hasOwnProperty.call(idxJson.dbs, newestPath), 'newest DB must remain in disk index');

      const costMap = getCachedSessionCostMap();
      assert.ok(costMap.has(`conv-${String(dbCount - 1).padStart(4, '0')}`), 'newest DB cost must be in costMap');

      // Test in-place update detection on newest DB
      const updatedBlob = buildGenMetadataBlob({ model: 'Gemini 4 Neon (Medium)', input: 2000000, output: 0, cached: 0, ts: nowSec - 30 });
      const dbUpd = new DatabaseSync(newestPath);
      dbUpd.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 0').run(updatedBlob);
      dbUpd.close();
      const tNew = new Date(Date.now() + 2000);
      fs.utimesSync(newestPath, tNew, tNew);

      const scanAfterUpd = runNativeStatsScan(true, { includeOlderHistory: false });
      assert.ok(scanAfterUpd.today.input_tokens > scanRes.today.input_tokens);

      // Add an uncached >30d DB and ensure runNativeStatsScan(false, { includeOlderHistory: true }) does NOT serve stale 30d-only cache
      const oldDbPath = path.join(convDir, 'conv-very-old.db');
      const oldTs = nowSec - 45 * 86400;
      createConvDb(
        oldDbPath,
        [{ idx: 1, status: 3, metadata: buildStepMetaBlob(oldTs), payload: buildStepPayloadBlob() }],
        [{ idx: 0, data: buildGenMetadataBlob({ input: 500000, output: 1000, cached: 0, ts: oldTs }) }]
      );
      const veryOldTime = new Date(oldTs * 1000);
      fs.utimesSync(oldDbPath, veryOldTime, veryOldTime);

      const scanFullAgain = runNativeStatsScan(false, { includeOlderHistory: true });
      assert.ok(scanFullAgain.all_events.some(e => e.timestamp_seconds === oldTs), 'older >30d DB must be scanned when includeOlderHistory=true after 30d-only scan');

      // Test archivedIds swap with equal archivedCount (1 -> 1)
      const swapDbPath = path.join(convDir, 'conv-arch-swap.db');
      const g0 = buildGenMetadataBlob({ input: 111111, output: 0, cached: 0, ts: nowSec - 20 });
      const g1 = buildGenMetadataBlob({ input: 222222, output: 0, cached: 0, ts: nowSec - 10 });
      createConvDb(
        swapDbPath,
        [
          { idx: 1, status: 3, metadata: buildStepMetaBlob(nowSec - 20), payload: buildStepPayloadBlob() },
          { idx: 2, status: 3, metadata: buildStepMetaBlob(nowSec - 10), payload: buildStepPayloadBlob() }
        ],
        [
          { idx: 0, data: g0 },
          { idx: 1, data: g1 }
        ]
      );
      const archPath = path.join(appDir, 'token_usage_archive.db');
      const archDb = new DatabaseSync(archPath);
      archDb.exec('CREATE TABLE archived_sources (source_key TEXT PRIMARY KEY);');
      archDb.exec('CREATE TABLE archived_generations (source_key TEXT, generation_idx INTEGER, model TEXT, input_tokens TEXT, output_tokens TEXT, cached_tokens TEXT, total_tokens TEXT, timestamp_seconds INTEGER, valid INTEGER, oversized INTEGER);');
      const swapRel = swapDbPath.replace(/\\/g, '/');
      archDb.prepare('INSERT INTO archived_sources VALUES (?)').run(swapRel);
      archDb.prepare('INSERT INTO archived_generations VALUES (?, 0, ?, ?, ?, ?, ?, ?, 0, 0)').run(swapRel, 'Gemini 4 Neon', '0', '0', '0', '0', nowSec - 20);
      archDb.close();

      const beforeSwap = scanNativeStatsJs({ includeOlderHistory: true });
      assert.equal(beforeSwap.all_events.some(e => e.input_tokens === 222222), true);
      assert.equal(beforeSwap.all_events.some(e => e.input_tokens === 111111), false);

      const archDb2 = new DatabaseSync(archPath);
      archDb2.prepare('UPDATE archived_generations SET generation_idx = 1 WHERE source_key = ?').run(swapRel);
      archDb2.close();
      const afterSwap = scanNativeStatsJs({ includeOlderHistory: true });
      assert.equal(afterSwap.all_events.some(e => e.input_tokens === 111111), true);
      assert.equal(afterSwap.all_events.some(e => e.input_tokens === 222222), false);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('analyzeSessionPerformance aligns steps by timestamp tolerance, excludes half-missing durations, and keys cache on pricing version', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-perf-align-'));
  const appDir = path.join(root, 'app');
  const convDir = path.join(appDir, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });

  const convId = 'conv-align-1';
  const dbPath = path.join(convDir, `${convId}.db`);
  // Step 4 has no matching gen_metadata; Step 7 matches gen idx 1 by timestamp (1000 -> 1000, 1100 -> 1100).
  // Gen idx 0 has half-missing duration (streamSec=0) so it must be excluded from latency/totalSpeed.
  const gen0 = (() => {
    const usage = Buffer.concat([pbVarint(1, 0), pbVarint(2, 1000000), pbVarint(3, 5000), pbVarint(5, 0), pbVarint(10, 500)]);
    const timing = pbBytes(4, pbVarint(1, 1000));
    const wrapped = Buffer.concat([pbBytes(4, usage), pbBytes(9, timing), pbBytes(11, pbVarint(1, 2)), pbString(19, 'Gemini 4 Neon (Medium)')]);
    return pbBytes(1, wrapped);
  })();
  const gen1 = buildGenMetadataBlob({ model: 'Gemini 4 Neon (Medium)', input: 1000000, output: 500, cached: 0, ts: 1100, ttftSec: 1, streamSec: 4, bodyTokens: 200 });

  createConvDb(
    dbPath,
    [
      { idx: 1, status: 3, metadata: buildStepMetaBlob(1000), payload: buildStepPayloadBlob('First') },
      { idx: 4, status: 3, metadata: buildStepMetaBlob(1050), payload: null },
      { idx: 7, status: 3, metadata: buildStepMetaBlob(1100), payload: buildStepPayloadBlob('Second') }
    ],
    [
      { idx: 0, data: gen0 },
      { idx: 1, data: gen1 }
    ]
  );

  try {
    await withEnv({ ANTIGRAVITY_APP_DATA_DIR: appDir }, async () => {
      const p1 = analyzeSessionPerformance(convId);
      assert.equal(p1.turnCount, 2);
      assert.equal(p1.latency.sampleCount, 1);
      assert.equal(p1.latency.totalSeconds, 5);
      assert.equal(p1.bodySpeed.sampleCount, 1);
      assert.equal(p1.bodySpeed.latest, 50);

      // Update pricing_config.json and ensure sessionPerfCache invalidates via pricingStateVersion
      fs.writeFileSync(path.join(appDir, 'pricing_config.json'), JSON.stringify({
        rates: { 'gemini 4 neon (medium)': { input: 10, output: 20, cached: 1 } }
      }), 'utf8');
      // Force mtime difference and check after updating
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(path.join(appDir, 'pricing_config.json'), future, future);
      // Clear 5s pricing check throttle by forcing a new appDir path or wait: pricing checks mtime every 5s; let's verify different appDir or call getModelPricing
      const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-perf-align2-'));
      const appDir2 = path.join(root2, 'app');
      fs.mkdirSync(path.join(appDir2, 'conversations'), { recursive: true });
      fs.copyFileSync(dbPath, path.join(appDir2, 'conversations', `${convId}.db`));
      fs.writeFileSync(path.join(appDir2, 'pricing_config.json'), JSON.stringify({
        rates: { 'gemini 4 neon (medium)': { input: 10, output: 20, cached: 1 } }
      }), 'utf8');
      try {
        await withEnv({ ANTIGRAVITY_APP_DATA_DIR: appDir2 }, () => {
          const p2 = analyzeSessionPerformance(convId);
          assert.ok(p2.cost.total > p1.cost.total);
        });
      } finally {
        fs.rmSync(root2, { recursive: true, force: true });
      }
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('account-manager handles isolated vault encryption, iv/tag validation, keystore migration, lockfile recovery, and null-quota switch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acct-'));
  const pluginDir = path.join(root, 'plugin_data');
  fs.mkdirSync(pluginDir, { recursive: true });
  if (process.platform !== 'win32') fs.chmodSync(pluginDir, 0o755);

  const rawBytesA = Buffer.from([0x01, 0x80, 0xff, 0xfe, 0x7b, 0x22, 0x61, 0x22, 0x3a, 0x31, 0x7d, 0x0a]);
  const rawBytesB = Buffer.from('{"token":"acct-b-secret","bin":true}\n', 'utf8');
  let activeCred = {
    found: true,
    targetName: 'gemini:antigravity',
    userName: 'antigravity',
    schemaKey: 'account',
    persist: 2,
    blobBase64: rawBytesA.toString('base64')
  };
  const writtenCreds = [];
  const mockAdapter = {
    platform: process.platform,
    supported: true,
    read: () => ({ ...activeCred }),
    write: (c) => {
      writtenCreds.push(c);
      activeCred = { ...c, found: true };
      return { written: true };
    }
  };

  try {
    await withEnv({ AGY_CONTEXT_PLUGIN_DATA_DIR: pluginDir, AGY_CONTEXT_TEST_MODE: '1' }, async () => {
      clearQuotaCache();
      clearPendingSwitchState();

      assert.equal(getVaultDir(), path.resolve(pluginDir));

      const enc = encryptCredentialBlob(rawBytesA.toString('base64'), { preferDpapi: false });
      assert.equal(enc.scheme, 'aes-256-gcm-v1');
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(pluginDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(path.join(pluginDir, '.vault.key')).mode & 0o777, 0o600);
      }
      assert.equal(decryptCredentialBlob(enc), rawBytesA.toString('base64'));

      // Validate IV (12B) and Tag (16B)
      assert.throws(() => decryptCredentialBlob({ ...enc, iv: Buffer.alloc(8).toString('base64') }), /IV/);
      assert.throws(() => decryptCredentialBlob({ ...enc, tag: Buffer.alloc(8).toString('base64') }), /认证标签/);

      // Stale lock recovery test
      const lockPath = path.join(pluginDir, '.vault.lock');
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now() - 60000, nonce: 'dead' }), 'utf8');
      const capA = captureCurrentAccountSnapshot(
        { account: { email: 'alice@example.com', name: 'Alice' }, quotaGroups: [], summary: {} },
        { credAdapter: mockAdapter, preferDpapi: false }
      );
      assert.equal(capA.captured, true);
      assert.equal(fs.existsSync(lockPath), false);

      // Capture Account B
      activeCred = { ...activeCred, blobBase64: rawBytesB.toString('base64') };
      const capB = captureCurrentAccountSnapshot(
        { account: { email: 'bob@example.com', name: 'Bob' }, quotaGroups: [], summary: {} },
        { credAdapter: mockAdapter, preferDpapi: false }
      );
      assert.equal(capB.captured, true);

      // Null outgoingQuota: reject switching onto identical snapshot (current active is Bob!)
      const dupSwitch = switchAccount(capB.account.id, { currentQuota: null, credAdapter: mockAdapter, preferDpapi: false });
      assert.equal(dupSwitch.success, false);
      assert.match(dupSwitch.error, /相同/);

      // Null outgoingQuota: rotate live credential to a fresh token and switch to Alice -> must back up outgoing safely
      const freshBytes = Buffer.from('rotated-live-token-xyz', 'utf8');
      activeCred = { ...activeCred, blobBase64: freshBytes.toString('base64') };
      const okSwitch = await switchAccountAsync(capA.account.id, { currentQuota: null, credAdapter: mockAdapter, preferDpapi: false });
      assert.equal(okSwitch.success, true);
      assert.equal(okSwitch.backedUpOutgoing, true);
      assert.equal(writtenCreds[writtenCreds.length - 1].schemaKey, 'account');
      assert.equal(writtenCreds[writtenCreds.length - 1].blobBase64, rawBytesA.toString('base64'));
      const backupPath = getOutgoingBackupPath();
      assert.equal(fs.existsSync(backupPath), true);
      const backupObj = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
      assert.equal(decryptCredentialBlob(backupObj.encryptedBlob), freshBytes.toString('base64'));
    });

    // Test OS keystore wrapping + automatic legacy .vault.key migration via mock keystore
    const migrateDir = path.join(root, 'migrate_vault');
    fs.mkdirSync(migrateDir, { recursive: true });
    const legacyHex = crypto.randomBytes(32).toString('hex');
    const legacyKeyPath = path.join(migrateDir, '.vault.key');
    fs.writeFileSync(legacyKeyPath, legacyHex, { encoding: 'utf8', mode: 0o600 });
    let keystoreMem = null;
    const mockKeystore = {
      supported: true,
      readKeyHex: () => keystoreMem,
      writeKeyHex: (h) => { keystoreMem = h; return true; }
    };
    const encMig = encryptCredentialBlob(rawBytesA.toString('base64'), { vaultDir: migrateDir, preferDpapi: false, keystore: mockKeystore });
    assert.equal(keystoreMem, legacyHex);
    assert.equal(fs.existsSync(legacyKeyPath), false, 'legacy .vault.key must be removed after keystore migration');
    assert.equal(decryptCredentialBlob(encMig, { vaultDir: migrateDir, keystore: mockKeystore }), rawBytesA.toString('base64'));

    // Test buildQuotaGroupsFromModels does not double-push m
    const groups = buildQuotaGroupsFromModels([
      {
        id: 'claude-sonnet-4.6',
        label: 'Claude Sonnet 4.6',
        groupKey: 'claude',
        remainingFraction: 0.25,
        remainingPercent: 25,
        resetTime: new Date(Date.now() + 7 * 86400 * 1000).toISOString(),
        weeklyWindow: { remainingFraction: 0.9, remainingPercent: 90, resetTime: new Date(Date.now() + 7 * 86400 * 1000).toISOString(), isExhausted: false }
      }
    ]);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].fiveHour.remainingPercent, 25);
    assert.equal(groups[0].weekly.remainingPercent, 90);
  } finally {
    clearQuotaCache();
    clearPendingSwitchState();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('task-monitor handles >512KB incremental transcript progress, killed filtering, untitled running fallback, and dismissed lock', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-taskmon-'));
  const appDir = path.join(root, 'app');
  const pluginDir = path.join(root, 'plugin');
  const convId = 'conv-long-progress';
  const tDir = path.join(appDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(tDir, { recursive: true });
  const tPath = path.join(tDir, 'transcript.jsonl');

  const lines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Turn 1', created_at: '2026-12-10T01:00:00Z' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      input_tokens: 5000,
      cache_read_tokens: 15000,
      output_tokens: 100,
      tool_calls: [
        { name: 'update_focus', args: { focus: 'Deep refactoring' } },
        { name: 'update_steps', args: { steps: [{ title: 'Step A', status: 'done' }, { title: 'Step B', status: 'in_progress' }] } }
      ],
      created_at: '2026-12-10T01:00:05Z'
    }),
    // Single line > 550KB (tests >512KB and firstNl === -1 single huge line)
    JSON.stringify({ step_index: 2, type: 'TOOL_OUTPUT', content: 'X'.repeat(560 * 1024), created_at: '2026-12-10T01:00:10Z' })
  ];
  fs.writeFileSync(tPath, lines.join('\n') + '\n', 'utf8');

  // Create conversation_summaries.db with running untitled task, killed task, killed subagent, and >45 parent tasks
  const sumDbPath = path.join(appDir, 'conversation_summaries.db');
  const sdb = new DatabaseSync(sumDbPath);
  try {
    sdb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        project_id TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        not_fully_idle INTEGER,
        killed INTEGER,
        last_user_input_time TEXT
      );
    `);
    const ins = sdb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const nowIso = new Date().toISOString();
    ins.run(convId, '', 'Working on refactor...', 3, nowIso, '["file:///C:/"]', 'CASCADE_RUN_STATUS_RUNNING', 'proj-1', '', 0, 1, 0, nowIso);
    ins.run('conv-killed', 'Killed Task', 'Should not run', 5, nowIso, '["file:///tmp/ws"]', 'CASCADE_RUN_STATUS_RUNNING', 'proj-1', '', 0, 1, 1, nowIso);
    ins.run('sub-killed', 'Sub Killed', '', 2, nowIso, '', 'CASCADE_RUN_STATUS_RUNNING', 'proj-1', convId, 1, 1, 1, nowIso);
    ins.run('sub-live', 'Sub Live', '', 2, nowIso, '', 'CASCADE_RUN_STATUS_RUNNING', 'proj-1', convId, 1, 1, 0, nowIso);
    for (let i = 0; i < 60; i++) {
      const tsIso = new Date(Date.now() - (i + 1) * 60000).toISOString();
      ins.run(`conv-extra-${i}`, `Task ${i}`, 'Summary', 4, tsIso, '["file:///"]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', '', 0, 0, 0, tsIso);
    }
  } finally {
    sdb.close();
  }

  try {
    await withEnv({ ANTIGRAVITY_APP_DATA_DIR: appDir, AGY_CONTEXT_PLUGIN_DATA_DIR: pluginDir, AGY_CONTEXT_TEST_MODE: '1', ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '' }, async () => {
      const p1 = extractTaskProgress(convId);
      assert.equal(p1.turnCount, 1);
      assert.equal(p1.turnStartedAt, Date.parse('2026-12-10T01:00:00Z'));
      assert.equal(p1.focus, 'Deep refactoring');
      assert.equal(p1.stepsTotal, 2);
      assert.equal(p1.stepsDone, 1);

      // Incremental append: Turn 2
      fs.appendFileSync(tPath, JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: 'Turn 2', created_at: '2026-12-10T01:05:00Z' }) + '\n', 'utf8');
      const p2 = extractTaskProgress(convId);
      assert.equal(p2.turnCount, 2);
      assert.equal(p2.turnStartedAt, Date.parse('2026-12-10T01:05:00Z'));

      const data = await getTaskMonitorData({ sessionLimit: 58 });
      assert.equal(data.sessions.length, 58);
      const liveTask = data.running.find(r => r.id === convId);
      assert.ok(liveTask, 'untitled running task must appear in fallback');
      assert.equal(liveTask.workspaceName, 'C:/');
      assert.equal(liveTask.subagentTotal, 2);
      assert.equal(liveTask.subagentRunning, 1, 'killed subagent must not count as running');
      assert.equal(data.running.some(r => r.id === 'conv-killed'), false, 'killed parent must not appear as running');

      const r1 = markTaskRead('conv-extra-0', Date.now());
      assert.equal(r1.success, true);
      const r2 = markAllTasksRead([{ id: 'conv-extra-1', updateTimeMs: Date.now() }]);
      assert.equal(r2.success, true);
      assert.equal(fs.existsSync(path.join(pluginDir, '.dismissed-unread.lock')), false);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(pluginDir).mode & 0o777, 0o700);
      }

      const hm = await getActivityHeatmapAsync({ days: 30, force: true });
      assert.equal(hm.spanDays, 30);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('task-monitor markAllTasksRead/Async supports id & conversationId and getTaskMonitorData force bypasses API/inflight caches', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-taskmon-force-'));
  const appDir = path.join(root, 'app');
  const pluginDir = path.join(root, 'plugin');
  fs.mkdirSync(appDir, { recursive: true });

  const nowIso = new Date().toISOString();
  let apiCalls = 0;
  let activeConvs = [
    { id: 'conv-v1', state: { runState: 'RUN_STATE_RUNNING', updateTime: nowIso }, metadata: { createTime: nowIso } }
  ];
  let holdNextGate = null;

  const srv = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/product.v1.ConversationService/ListConversations') {
      apiCalls += 1;
      const callNum = apiCalls;
      const respond = (convs) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: convs }));
      };
      if (holdNextGate && callNum === holdNextGate.callNum) {
        holdNextGate.onHit(respond);
        return;
      }
      respond(activeConvs);
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();

  try {
    await withEnv({
      ANTIGRAVITY_APP_DATA_DIR: appDir,
      AGY_CONTEXT_PLUGIN_DATA_DIR: pluginDir,
      AGY_CONTEXT_TEST_MODE: '1',
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${addr.port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-force-1'
    }, async () => {
      // 1. Both sync and async bulk mark-read accept { conversationId } and { id }
      const rSync = markAllTasksRead([
        { conversationId: 'conv-cid-1', updateTimeMs: 100001 },
        { id: 'conv-id-1', updateTimeMs: 100002 },
        { updateTimeMs: 100003 }
      ]);
      assert.equal(rSync.success, true);
      assert.equal(rSync.count, 2);

      const rAsync = await markAllTasksReadAsync([
        { conversationId: 'conv-cid-2', updateTimeMs: 200001 },
        { id: 'conv-id-2', updateTimeMs: 200002 }
      ]);
      assert.equal(rAsync.success, true);
      assert.equal(rAsync.count, 2);

      const dismissed = JSON.parse(fs.readFileSync(path.join(pluginDir, 'dismissed-unread.json'), 'utf8'));
      assert.equal(dismissed['conv-cid-1'], 100001);
      assert.equal(dismissed['conv-id-1'], 100002);
      assert.equal(dismissed['conv-cid-2'], 200001);
      assert.equal(dismissed['conv-id-2'], 200002);

      // 2. Initial fetch caches API list for 3s; force: true bypasses cachedApiList
      const d1 = await getTaskMonitorData({ sessionLimit: 60 });
      assert.equal(apiCalls, 1);
      assert.equal(d1.running.some(r => r.id === 'conv-v1'), true);

      activeConvs = [
        { id: 'conv-v2', state: { runState: 'RUN_STATE_RUNNING', updateTime: nowIso }, metadata: { createTime: nowIso } }
      ];
      const dCached = await getTaskMonitorData({ sessionLimit: 60 });
      assert.equal(apiCalls, 1, 'non-forced call within 3s should reuse cachedApiList');
      assert.equal(dCached.running.some(r => r.id === 'conv-v1'), true);

      const dForced = await getTaskMonitorData({ sessionLimit: 60, force: true });
      assert.equal(apiCalls, 2, 'force: true must bypass cachedApiList');
      assert.equal(dForced.running.some(r => r.id === 'conv-v2'), true);
      assert.equal(dForced.running.some(r => r.id === 'conv-v1'), false);
    });

    // 3. force: true does not coalesce onto stale non-forced inflightApiFetch, and stale slow response does not clobber newer forced cache
    let releaseSlow = null;
    const slowHitPromise = new Promise((resolve) => {
      holdNextGate = {
        callNum: 3,
        onHit: (respond) => {
          releaseSlow = () => respond([
            { id: 'conv-stale-slow', state: { runState: 'RUN_STATE_RUNNING', updateTime: nowIso }, metadata: { createTime: nowIso } }
          ]);
          resolve();
        }
      };
    });
    activeConvs = [
      { id: 'conv-fresh-fast', state: { runState: 'RUN_STATE_RUNNING', updateTime: nowIso }, metadata: { createTime: nowIso } }
    ];

    await withEnv({
      ANTIGRAVITY_APP_DATA_DIR: appDir,
      AGY_CONTEXT_PLUGIN_DATA_DIR: pluginDir,
      AGY_CONTEXT_TEST_MODE: '1',
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${addr.port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-force-2'
    }, async () => {
      const slowNonForced = getTaskMonitorData({ sessionLimit: 60 });
      await slowHitPromise;
      const fastForced = await getTaskMonitorData({ sessionLimit: 60, force: true });
      assert.equal(apiCalls, 4, 'force: true must start a fresh fetch instead of awaiting non-forced inflightApiFetch');
      assert.equal(fastForced.running.some(r => r.id === 'conv-fresh-fast'), true);

      releaseSlow();
      await slowNonForced;

      const afterBoth = await getTaskMonitorData({ sessionLimit: 60 });
      assert.equal(apiCalls, 4);
      assert.equal(afterBoth.running.some(r => r.id === 'conv-fresh-fast'), true, 'older inflight response must not overwrite newer forced cache');
    });
  } finally {
    await new Promise(r => srv.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('sidecar-bridge callSidecarApiDetailed preserves HTTP errors, enforces headers/token, and handles network failures', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-'));
  const pluginDir = path.join(root, 'plugin_data');
  fs.mkdirSync(pluginDir, { recursive: true });
  if (process.platform !== 'win32') fs.chmodSync(pluginDir, 0o755);

  const received = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      received.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      if (req.url === '/api/bad') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Bad param' }));
        return;
      }
      if (req.url === '/api/ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/huge') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const chunk = Buffer.alloc(1024 * 1024, 0x41);
        for (let i = 0; i < 17; i++) res.write(chunk);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('nope');
    });
  });

  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();

  try {
    await withEnv({ AGY_CONTEXT_PLUGIN_DATA_DIR: pluginDir }, async () => {
      writeSidecarRuntime({ port: addr.port, host: '127.0.0.1', token: 'sec-tok-123' });
      assert.equal(getSidecarRuntimePath(), path.join(path.resolve(pluginDir), 'sidecar-runtime.json'));
      assert.equal(readSidecarRuntime().port, addr.port);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(pluginDir).mode & 0o777, 0o700);
      }

      markPendingMcpRefresh();
      assert.equal(hasPendingMcpRefresh(), true);
      assert.equal(clearPendingMcpRefresh(), true);
      assert.equal(hasPendingMcpRefresh(), false);

      const okRes = await callSidecarApiDetailed('/api/ok', {
        method: 'POST',
        headers: { 'X-Context-Settings-Token': 'custom-hdr' }
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.status, 200);
      assert.deepEqual(okRes.data, { ok: true });
      assert.equal(received[0].headers['x-sidecar-token'], 'sec-tok-123');
      assert.equal(received[0].headers['content-type'], 'application/json');
      assert.equal(received[0].headers['x-context-settings-token'], 'custom-hdr');

      const badRes = await callSidecarApiDetailed('/api/bad', { method: 'POST', body: { x: 1 } });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.status, 400);
      assert.equal(badRes.networkError, false);
      assert.equal(badRes.error, 'Bad param');
      assert.deepEqual(badRes.data, { success: false, error: 'Bad param' });

      const collapsed = await callSidecarApi('/api/bad', { method: 'POST', body: { x: 1 } });
      assert.equal(collapsed, null);

      const hugeRes = await callSidecarApiDetailed('/api/huge', { timeoutMs: 5000 });
      assert.equal(hugeRes.ok, false);
      assert.equal(hugeRes.networkError, false);
      assert.match(hugeRes.error || '', /16 MB/);

      removeSidecarRuntime();
      const offline = await callSidecarApiDetailed('/api/ok');
      assert.equal(offline.ok, false);
      assert.equal(offline.networkError, true);
    });
  } finally {
    srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('font-cache uses memory cache keyed by mtime and applies 10-minute backoff after fetch failures', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fonts-'));
  const pluginDir = path.join(root, 'plugin_data');
  fs.mkdirSync(pluginDir, { recursive: true });
  if (process.platform !== 'win32') fs.chmodSync(pluginDir, 0o755);

  try {
    await withEnv({ AGY_CONTEXT_PLUGIN_DATA_DIR: pluginDir }, async () => {
      clearFontCacheState();
      let fetchCalls = 0;
      const failFetcher = async () => {
        fetchCalls++;
        throw new Error('offline');
      };

      const first = await refreshGoogleFontsCssAsync({ fetcher: failFetcher });
      assert.equal(first, false);
      assert.equal(fetchCalls, 1);

      const second = await refreshGoogleFontsCssAsync({ fetcher: failFetcher });
      assert.equal(second, false);
      assert.equal(fetchCalls, 1, 'subsequent fetch within 10min cooldown must be skipped');

      const ok = await refreshGoogleFontsCssAsync({
        force: true,
        fetcher: async () => {
          fetchCalls++;
          return '@font-face { font-family: "Google Sans"; src: url(https://example.com/a.woff2); }';
        }
      });
      assert.equal(ok, true);
      assert.equal(fetchCalls, 2);
      assert.equal(fs.existsSync(getGoogleFontsCachePath()), true);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(pluginDir).mode & 0o777, 0o700);
      }

      const hit1 = readCachedGoogleFontsCss();
      const hit2 = readCachedGoogleFontsCss();
      assert.ok(hit1 && hit2 && hit1.css === hit2.css);
      const htmlInfo = getGoogleFontsCssForHtml();
      assert.ok(htmlInfo.css.includes('@font-face'));
    });
  } finally {
    clearFontCacheState();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fetchOfficialContextUsage handles Connect frame flags and fast-exits on initial frame without usage', async () => {
  const mkFrame = (flags, obj) => {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const hdr = Buffer.alloc(5);
    hdr[0] = flags;
    hdr.writeUInt32BE(body.length, 1);
    return Buffer.concat([hdr, body]);
  };

  let mode = 'empty';
  const srv = http.createServer((req, res) => {
    req.resume();
    if (req.url?.includes('StreamAgentStateUpdates')) {
      res.writeHead(200, { 'Content-Type': 'application/connect+json' });
      if (mode === 'usage') {
        res.write(mkFrame(0x00, { agentState: { contextWindowUsage: { maxContextTokens: 512000, estimatedTokensUsed: 12345, tokenGroups: [] } } }));
      } else if (mode === 'end') {
        res.write(mkFrame(0x02, { error: { code: 'not_found' } }));
        res.end();
      } else {
        res.write(mkFrame(0x00, { agentState: {} }));
      }
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();

  try {
    await withEnv({ ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${addr.port}`, ANTIGRAVITY_CSRF_TOKEN: 'test-csrf' }, async () => {
      const t0 = Date.now();
      const rEmpty = await fetchOfficialContextUsage('conv-empty');
      assert.equal(rEmpty, null);
      assert.ok(Date.now() - t0 < 500, 'initial frame without usage must fast-exit without 1.8s hang');

      mode = 'end';
      const rEnd = await fetchOfficialContextUsage('conv-end');
      assert.equal(rEnd, null);

      mode = 'usage';
      const rUsage = await fetchOfficialContextUsage('conv-live');
      assert.equal(rUsage.maxContextTokens, 512000);
      assert.equal(rUsage.estimatedTokensUsed, 12345);
    });
  } finally {
    srv.close();
  }
});
