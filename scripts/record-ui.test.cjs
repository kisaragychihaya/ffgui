'use strict';

// 运行：node --test scripts/record-ui.test.cjs
// 屏幕录制页的异步竞态回归：getUserMedia / getDisplayMedia 迟到回调不得写入
// 已被取消或已换代的状态，过期流必须立即 stop，也不得替换正在使用的采集流。
// 页面脚本按函数名截取到 vm 上下文，媒体 API 用 deferred Promise 控制返回时机。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  repo, loadFunctions, deferred, flush, translator, makeStream,
} = require('./ui-test-utils.cjs');

const src = fs.readFileSync(path.join(repo, 'html/js/record.js'), 'utf8');

function el(over = {}) {
  return {
    classList: { add() {}, remove() {}, toggle() {} },
    style: { setProperty() {} },
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    appendChild() {},
    addEventListener() {},
    play() { return Promise.resolve(); },
    ...over,
  };
}

function setup() {
  const calls = { prepare: [], display: 0, mic: 0, capture: [], logs: [], updates: 0 };
  const display = deferred();
  const mic = deferred();
  const els = {
    sourceModal: el(),
    status: el(),
    chkSysAudio: el(),
    chkMic: el({ checked: true }),
    selMic: el({ value: '' }),
    itemMicDevice: el(),
  };
  const state = {
    captureStream: null,
    sourceId: null,
    sourceName: null,
    micStream: null,
    recording: false,
    starting: false,
    stopping: false,
    busyRemux: false,
    acquiring: false,
    captureTicket: 0,
    micTicket: 0,
  };
  const ctx = {
    state,
    els,
    t: translator(),
    window: {
      ffgui: {
        platform: 'win32',
        prepareDesktopSource: (id) => {
          calls.prepare.push(id);
          return Promise.resolve();
        },
      },
    },
    navigator: {
      mediaDevices: {
        getDisplayMedia: () => {
          calls.display += 1;
          return display.promise;
        },
        getUserMedia: () => {
          calls.mic += 1;
          return mic.promise;
        },
      },
    },
    log: (text) => calls.logs.push(text),
    updateUI: () => { calls.updates += 1; },
    setCapture: (stream, name) => {
      calls.capture.push({ stream, name });
      state.captureStream = stream;
    },
    openSourcePicker: () => { calls.picker = (calls.picker || 0) + 1; },
    errText: (err) => String((err && err.message) || err),
  };
  loadFunctions(src, [
    'captureCurrent', 'stopCaptureStream', 'chooseSource', 'reacquireSource',
    'acquireMic', 'stopMicStream',
  ], ctx);
  return { ctx, calls, display, mic };
}

test('麦克风：授权期间取消勾选，迟到的多条音轨全部 stop 且不写回 state', async () => {
  const { ctx, calls, mic } = setup();
  ctx.els.chkMic.checked = true;

  const pending = ctx.acquireMic();
  assert.equal(calls.mic, 1, '应发起一次 getUserMedia');

  // 授权窗还开着时用户取消勾选：先 stop 当前（空）流并推进代际
  ctx.els.chkMic.checked = false;
  ctx.stopMicStream();

  const late = makeStream('late', ['audio', 'audio']);
  mic.resolve(late);

  assert.equal(await pending, false, '已取消的授权不得报告成功');
  assert.deepEqual(late.tracks.map((track) => track.stopped), [true, true],
    '迟到返回流的全部音轨都必须关闭');
  assert.equal(ctx.state.micStream, null, '不得把已取消的流写回 state');
});

test('麦克风：新授权接管后，旧授权返回的流被关闭且不会覆盖新流', async () => {
  const { ctx, calls } = setup();
  ctx.els.chkMic.checked = true;
  const slots = [];
  ctx.navigator.mediaDevices.getUserMedia = () => {
    calls.mic += 1;
    const slot = deferred();
    slots.push(slot);
    return slot.promise;
  };

  const first = ctx.acquireMic();
  const second = ctx.acquireMic();
  assert.equal(calls.mic, 2);

  const fresh = makeStream('fresh', ['audio']);
  slots[1].resolve(fresh);
  assert.equal(await second, true);
  assert.equal(ctx.state.micStream, fresh, '较新的授权结果应成为当前麦克风');

  const stale = makeStream('stale', ['audio', 'audio']);
  slots[0].resolve(stale);
  assert.equal(await first, false);
  assert.deepEqual(stale.tracks.map((track) => track.stopped), [true, true],
    '过期返回流的全部音轨都必须关闭');
  assert.equal(ctx.state.micStream, fresh, '旧流不得覆盖新流');
  assert.equal(fresh.tracks[0].stopped, false, '新流不得被旧回调关闭');
});

test('来源采集：并发 chooseSource 被防重入挡住，只发起一次 prepare/getDisplayMedia', async () => {
  const { ctx, calls, display } = setup();
  const first = ctx.chooseSource({ id: 'screen-1', name: '屏幕 1' });
  await flush();
  assert.deepEqual(calls.prepare, ['screen-1']);
  assert.equal(calls.display, 1);

  // 采集尚未落地时再点另一个来源：acquiring 防重入，不得并发 prepare
  await ctx.chooseSource({ id: 'screen-2', name: '屏幕 2' });
  assert.deepEqual(calls.prepare, ['screen-1'], '第二次选择不得覆盖主进程登记的来源');
  assert.equal(calls.display, 1);

  const stream = makeStream('screen-1');
  display.resolve(stream);
  await first;
  assert.equal(calls.capture.length, 1);
  assert.equal(calls.capture[0].stream, stream);
  assert.equal(ctx.state.sourceId, 'screen-1');
  assert.equal(ctx.state.acquiring, false);
});

test('来源采集：代际失效后迟到的 getDisplayMedia 流被 stop，不替换当前采集流', async () => {
  const { ctx, calls, display } = setup();
  const current = makeStream('current');
  ctx.state.captureStream = current;
  ctx.state.sourceId = 'screen-1';
  ctx.state.sourceName = '屏幕 1';

  const pending = ctx.chooseSource({ id: 'screen-1', name: '屏幕 1' });
  await flush();
  assert.equal(calls.display, 1);

  // 模拟页面卸载/换代：采集结果回来时已不属于当前代
  ctx.state.captureTicket += 1;

  const late = makeStream('late', ['video', 'audio']);
  display.resolve(late);
  await pending;

  assert.deepEqual(late.tracks.map((track) => track.stopped), [true, true],
    '过期采集流必须立即关闭全部轨道');
  assert.equal(ctx.state.captureStream, current, '不得替换当前采集流');
  assert.deepEqual(current.tracks.map((track) => track.stopped), [false],
    '当前采集流不得被旧回调停掉');
  assert.equal(calls.capture.length, 0, '过期回调不得调用 setCapture');
});

test('来源采集：starting/recording 后迟到的流被关闭，不能迟到替换 captureStream', async () => {
  const { ctx, calls, display } = setup();
  const current = makeStream('current');
  ctx.state.captureStream = current;

  const pending = ctx.chooseSource({ id: 'screen-1', name: '屏幕 1' });
  await flush();

  ctx.state.starting = true;
  const late = makeStream('late');
  display.resolve(late);
  await pending;

  assert.deepEqual(late.tracks.map((track) => track.stopped), [true]);
  assert.equal(ctx.state.captureStream, current);
  assert.equal(calls.capture.length, 0);
});

test('来源采集：reacquireSource 在采集中被防重入，不覆盖 pending 来源', async () => {
  const { ctx, calls, display } = setup();
  ctx.state.sourceId = 'screen-1';
  ctx.state.sourceName = '屏幕 1';

  const pending = ctx.chooseSource({ id: 'screen-1', name: '屏幕 1' });
  await flush();
  await ctx.reacquireSource();
  assert.deepEqual(calls.prepare, ['screen-1'], '重采不得在采集中并发 prepare');
  assert.equal(calls.display, 1);

  const stream = makeStream('screen-1');
  display.resolve(stream);
  await pending;
  assert.equal(calls.capture.length, 1);
  assert.equal(ctx.state.sourceId, 'screen-1');
});
