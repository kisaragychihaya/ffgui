'use strict';

// 运行：node --test scripts/merge-ui.test.cjs
// 合并页异步竞态回归：清空/开始任务后，迟到的文件探测不得重新入队；
// 多次添加按调用顺序落地；字幕 A/B 乱序只有最新一次生效，旧请求不得提前结束加载态。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  repo, loadFunctions, deferred, flush, translator,
} = require('./ui-test-utils.cjs');

const src = fs.readFileSync(path.join(repo, 'html/js/merge.js'), 'utf8');

function setup() {
  const calls = { probes: [], subtitle: [], logs: [] };
  const probeQueues = [];
  const subtitleQueues = [];
  const state = {
    files: [],
    subtitle: null,
    outputDir: null,
    running: false,
    dragIndex: -1,
    queueGen: 0,
    adding: 0,
    subtitleTicket: 0,
    subtitleBusy: false,
  };
  const ctx = {
    state,
    addChain: Promise.resolve(),
    els: {
      start: { disabled: false },
      fileList: { innerHTML: '', appendChild() {}, querySelectorAll: () => [] },
      format: { value: 'mp4', innerHTML: '', appendChild() {} },
    },
    t: translator(),
    baseName: (p) => String(p).split(/[\\/]/).pop(),
    log: (text) => calls.logs.push(text),
    renderFileList: () => {
      const minFiles = state.subtitle ? 1 : 2;
      ctx.els.start.disabled = state.running || state.adding > 0 || state.subtitleBusy
        || state.files.length < minFiles;
    },
    renderSubtitle: () => {},
    updateFormatOptions: () => {},
    window: {
      ffgui: {
        probeMedia: (paths) => {
          calls.probes.push(paths.slice());
          const slot = deferred();
          probeQueues.push(slot);
          return slot.promise;
        },
        probeSubtitle: (p) => {
          calls.subtitle.push(p);
          const slot = deferred();
          subtitleQueues.push(slot);
          return slot.promise;
        },
      },
    },
  };
  loadFunctions(src, ['addFiles', 'setSubtitle'], ctx);
  return { ctx, calls, probeQueues, subtitleQueues };
}

test('文件添加：清空后迟到的 probe 结果不得重新入队', async () => {
  const { ctx, probeQueues } = setup();
  const pending = ctx.addFiles(['a.mp4']);
  await flush();
  assert.equal(probeQueues.length, 1, '应发起一次探测');

  // 清空：代际推进，旧批次作废
  ctx.state.queueGen += 1;
  ctx.state.files = [];

  probeQueues[0].resolve([{ file: 'a.mp4', duration: 10, hasVideo: true, hasAudio: true }]);
  await pending;

  assert.deepEqual(ctx.state.files, [], '清空后旧探测不得把文件塞回队列');
  assert.equal(ctx.state.adding, 0, '在途批次计数必须归零');
  assert.equal(ctx.els.start.disabled, true, '空队列时开始按钮保持禁用');
});

test('文件添加：开始任务后迟到的 probe 结果不得修改队列', async () => {
  const { ctx, probeQueues } = setup();
  const pending = ctx.addFiles(['a.mp4']);
  await flush();

  // 模拟开始任务：running + 代际推进
  ctx.state.running = true;
  ctx.state.queueGen += 1;

  probeQueues[0].resolve([{ file: 'a.mp4', duration: 10, hasVideo: true, hasAudio: true }]);
  await pending;

  assert.deepEqual(ctx.state.files, [], '任务运行中旧探测不得改队列');
  assert.equal(ctx.state.adding, 0);
});

test('文件添加：多次添加按调用顺序落地，不会后加的先入队', async () => {
  const { ctx, calls, probeQueues } = setup();
  const first = ctx.addFiles(['a.mp4']);
  const second = ctx.addFiles(['b.mp4']);
  await flush();

  // 串行队列：第二次必须等第一次探测完成，不能并发抢占队列位置
  assert.deepEqual(calls.probes, [['a.mp4']]);
  assert.equal(ctx.state.adding, 2);

  probeQueues[0].resolve([{ file: 'a.mp4', duration: 10, hasVideo: true, hasAudio: true }]);
  await first;
  await flush();
  assert.deepEqual(calls.probes, [['a.mp4'], ['b.mp4']]);

  probeQueues[1].resolve([{ file: 'b.mp4', duration: 20, hasVideo: false, hasAudio: true }]);
  await second;

  assert.deepEqual(ctx.state.files.map((f) => f.path), ['a.mp4', 'b.mp4']);
  assert.equal(ctx.state.adding, 0);
});

test('字幕：A/B 乱序返回时只有 B 生效，A 的 finally 不得提前结束 busy', async () => {
  const { ctx, calls, subtitleQueues } = setup();
  const first = ctx.setSubtitle('a.srt');
  const second = ctx.setSubtitle('b.srt');
  assert.deepEqual(calls.subtitle, ['a.srt', 'b.srt']);
  assert.equal(ctx.state.subtitle, null, '字幕槽位要等最新探测结果落地才更新');
  assert.equal(ctx.state.subtitleBusy, true);

  // 旧的 A 先返回：不得写 cues/状态，也不得把 B 的加载态清掉
  subtitleQueues[0].resolve(1000);
  await first;
  assert.equal(ctx.state.subtitleBusy, true, 'A 的 finally 不得提前置空闲');
  assert.equal(ctx.state.subtitle, null, 'A 的结果不得写入字幕槽位');

  subtitleQueues[1].resolve(2000);
  await second;

  assert.equal(ctx.state.subtitleBusy, false);
  assert.equal(ctx.state.subtitle.path, 'b.srt');
  assert.equal(ctx.state.subtitle.duration, 2000);
  assert.equal(ctx.els.start.disabled, true, '队列仍为空，开始按钮保持禁用');
});
