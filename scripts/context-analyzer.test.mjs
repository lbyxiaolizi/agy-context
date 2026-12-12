import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeTranscript, getModelPricing } from './context-analyzer.mjs';
import { GITHUB_REPO } from './updater.mjs';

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
    assert.equal(beforeStatus.desktop?.exists, true);
    assert.equal(beforeStatus.desktop?.supported, true);
    assert.equal(beforeStatus.desktop?.isUnlocked, false);
    assert.equal(beforeStatus.desktop?.isOfficialUnpatched, true);

    const applied = await unlocker.applyUnlock('desktop');
    assert.equal(applied.success, true);

    const unlockedStatus = await unlocker.getOverallUnlockStatus({ forceRefresh: true });
    assert.equal(unlockedStatus.desktop?.isUnlocked, true);
    assert.equal(unlockedStatus.desktop?.mode, 'dynamic');
    assert.equal(unlockedStatus.desktop?.hasBackup, true);

    const restored = await unlocker.restoreOriginal('desktop');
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
