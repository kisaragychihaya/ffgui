'use strict';

// 运行：node --test scripts/dub-ui.test.cjs
// 字幕配音页异步竞态回归：字幕 A/B 乱序返回时只有最新请求可以写 cues/状态/busy；
// 重复触发的引擎状态查询也不能让旧下载快照覆盖新状态。
// 页面脚本按函数名截取到 vm 上下文，解析/状态查询用 deferred Promise 控制返回顺序。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  repo, loadFunctions, deferred, translator,
} = require('./ui-test-utils.cjs');

const src = fs.readFileSync(path.join(repo, 'html/js/dub.js'), 'utf8');

function setup() {
  const calls = { parse: [], status: 0, logs: [], statusKeys: [], renders: 0, buttons: 0 };
  const parseQueues = [];
  const statusQueues = [];
  const state = {
    video: null,
    subtitle: null,
    cues: [],
    subtitleDurationMs: 0,
    status: null,
    statusLoaded: false,
    statusError: null,
    downloading: null,
    running: false,
    busy: false,
    subtitleTicket: 0,
    statusTicket: 0,
  };
  const ctx = {
    state,
    els: {},
    t: translator(),
    baseName: (p) => String(p).split(/[\\/]/).pop(),
    formatMs: (ms) => String(ms),
    normalizeCues: (list) => (Array.isArray(list) ? list : []),
    errText: (err) => String((err && err.message) || err),
    log: (text) => calls.logs.push(text),
    setStatus: (key, vars) => calls.statusKeys.push({ key, vars }),
    renderSource: () => { calls.renders += 1; },
    renderEngine: () => { calls.renders += 1; },
    renderSpeakers: () => { calls.renders += 1; },
    updateButtons: () => { calls.buttons += 1; },
    window: {
      ffgui: {
        dubParseSubtitle: (p) => {
          calls.parse.push(p);
          const slot = deferred();
          parseQueues.push(slot);
          return slot.promise;
        },
        dubStatus: () => {
          calls.status += 1;
          const slot = deferred();
          statusQueues.push(slot);
          return slot.promise;
        },
      },
    },
  };
  loadFunctions(src, ['setSubtitle', 'loadStatus'], ctx);
  return { ctx, calls, parseQueues, statusQueues };
}

test('字幕：A/B 乱序返回时只有 B 生效，A 不得提前把 busy 置回空闲', async () => {
  const { ctx, calls, parseQueues } = setup();
  const first = ctx.setSubtitle('a.srt');
  const second = ctx.setSubtitle('b.srt');
  assert.deepEqual(calls.parse, ['a.srt', 'b.srt']);
  assert.equal(ctx.state.subtitle, 'b.srt');
  assert.equal(ctx.state.busy, true);

  const cueA = [{ index: 1, startMs: 0, endMs: 1000, text: 'A' }];
  const cueB = [{ index: 1, startMs: 0, endMs: 2000, text: 'B' }];
  const parsedBefore = calls.statusKeys.filter((entry) => entry.key === 'dub.statusParsed').length;

  // 旧请求先返回：不得写 cues/状态，也不得把新请求的 busy 清掉
  parseQueues[0].resolve({ cues: cueA, durationMs: 1000 });
  await first;
  assert.equal(ctx.state.busy, true, 'A 的 finally 不得提前结束 busy');
  assert.equal(ctx.state.cues.length, 0, 'A 的结果不得写入 cues');
  assert.equal(ctx.state.subtitle, 'b.srt');
  assert.equal(calls.statusKeys.filter((entry) => entry.key === 'dub.statusParsed').length,
    parsedBefore, 'A 不得写解析完成状态');

  parseQueues[1].resolve({ cues: cueB, durationMs: 2000 });
  await second;

  assert.equal(ctx.state.busy, false, '最新请求结束时才清 busy');
  assert.deepEqual(ctx.state.cues, cueB, '只有 B 的 cues 生效');
  assert.equal(ctx.state.subtitleDurationMs, 2000);
  assert.equal(calls.statusKeys.filter((entry) => entry.key === 'dub.statusParsed').length,
    parsedBefore + 1, '只有 B 写解析完成状态');
  assert.equal(calls.statusKeys[calls.statusKeys.length - 1].vars.count, 1);
});

test('引擎状态：重复 loadStatus 时旧快照不得覆盖新的下载状态', async () => {
  const { ctx, calls, statusQueues } = setup();
  const first = ctx.loadStatus();
  const second = ctx.loadStatus();
  assert.equal(calls.status, 2);

  // 新请求先落地：引擎就绪、没有下载任务
  statusQueues[1].resolve({ state: 'ok', downloading: null, speakers: ['Vivian'] });
  await second;
  assert.equal(ctx.state.statusLoaded, true);
  assert.equal(ctx.state.status.state, 'ok');
  assert.equal(ctx.state.downloading, null);

  // 旧请求晚到：带着过期的 downloading 快照，必须被丢弃
  statusQueues[0].resolve({
    state: 'no-model',
    downloading: { file: 'old.gguf', receivedBytes: 10, totalBytes: 100 },
  });
  await first;

  assert.equal(ctx.state.status.state, 'ok', '旧快照不得回退引擎状态');
  assert.equal(ctx.state.downloading, null, '旧快照不得复活已结束的下载进度');
  assert.equal(ctx.state.statusLoaded, true);
});

test('声音克隆纯逻辑：modelModeOf / modelReadyForMode / validateDubJob / buildDubJob', () => {
  const ctx = {
    t: translator(),
    window: { i18n: { t: translator() } },
  };
  const startMarker = '// ---------- 纯逻辑开始';
  const endMarker = '// ---------- 纯逻辑结束';
  const start = src.indexOf(startMarker);
  const end = src.indexOf(endMarker);
  assert.ok(start >= 0 && end > start, '应能截取 dub.js 纯逻辑段');
  const snippet = src.slice(start, end)
    + '\nmodule.exports = { modelModeOf, modelReadyForMode, validateDubJob, buildDubJob };';
  const vm = require('node:vm');
  ctx.module = { exports: {} };
  vm.createContext(ctx);
  vm.runInContext(snippet, ctx);
  const { modelModeOf, modelReadyForMode, validateDubJob, buildDubJob } = ctx.module.exports;

  assert.equal(modelModeOf('preset'), 'customvoice');
  assert.equal(modelModeOf('clone'), 'base');

  const dualStatus = {
    state: 'ok',
    models: {
      customvoice: { present: true, variant: 'Q8_0' },
      base: { present: false },
    },
  };
  assert.equal(modelReadyForMode(dualStatus, 'preset'), true);
  assert.equal(modelReadyForMode(dualStatus, 'clone'), false);
  assert.equal(modelReadyForMode({ state: 'missing-engine', models: dualStatus.models }, 'preset'), false);
  // 兼容旧状态快照（无 customvoice/base 子对象）
  assert.equal(modelReadyForMode({ state: 'ok', models: {} }, 'preset'), true);
  assert.equal(modelReadyForMode({ state: 'ok', models: {} }, 'clone'), false);

  const cloneJob = buildDubJob({
    id: 'c1',
    video: 'a.mp4',
    subtitle: 'a.srt',
    language: 'chinese',
    speaker: 'Vivian',
    voiceMode: 'clone',
    refAudio: '  ref.wav  ',
    refText: '  你好  ',
    backend: 'auto',
    container: 'same',
    variant: 'Q8_0',
    mix: false,
    mixVolumeDb: 0,
  });
  assert.equal(cloneJob.voiceMode, 'clone');
  assert.equal(cloneJob.refAudio, 'ref.wav');
  assert.equal(cloneJob.refText, '你好');
  assert.deepEqual([...validateDubJob({ ...cloneJob, speaker: 'NOT_A_SPEAKER' })], []);
  assert.ok(validateDubJob({ ...cloneJob, refAudio: '' }).length > 0);

  const presetJob = buildDubJob({ ...cloneJob, voiceMode: 'preset' });
  assert.equal(presetJob.refAudio, '');
  assert.equal(presetJob.refText, '');
  assert.deepEqual([...validateDubJob(presetJob)], []);
  assert.ok(validateDubJob({ ...presetJob, speaker: 'NOT_A_SPEAKER' }).length > 0);
});
