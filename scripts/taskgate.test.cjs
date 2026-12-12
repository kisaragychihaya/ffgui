'use strict';

// 运行：node --test scripts/taskgate.test.cjs
// 退出等待逻辑（main/taskgate.js）的单元测试：四个任务模块全部用桩注入，
// 不 require 真实 electron / ffmpeg，不启动任何子进程，也不会真的退出应用。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repo = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(repo, 'main/taskgate.js'), 'utf8');

function load(initialBusy = {}) {
  const state = { ffmpeg: false, recording: false, disc: false, cdrip: false, dub: false, ...initialBusy };
  const calls = [];
  const hooks = { onCancel: null, throwCancel: new Set(), busyError: false };
  const cancel = (name) => {
    calls.push(name);
    if (hooks.throwCancel.has(name)) throw new Error(`cancel ${name} failed`);
    if (hooks.onCancel) hooks.onCancel(name, () => { state[name] = false; });
    else state[name] = false;
  };
  const busy = (key) => () => {
    if (hooks.busyError) throw new Error('busy query failed');
    return state[key];
  };
  const modules = {
    './ffmpeg': {
      isTaskRunning: busy('ffmpeg'),
      isRecording: busy('recording'),
      cancelCurrentTask: () => cancel('ffmpeg'),
      discardOpenRecords: () => cancel('recording'),
    },
    './disc': { isRunning: busy('disc'), cancelActive: () => cancel('disc') },
    './cdrip': { isRunning: busy('cdrip'), cancelActive: () => cancel('cdrip') },
    // taskgate 对 dub 必须查 isBusy（配音任务或模型下载），仅 isRunning 会漏掉下载；
    // 这里让 isRunning 恒为 false，确保用例真的走到 isBusy
    './dub': { isRunning: () => false, isBusy: busy('dub'), cancelActive: () => cancel('dub') },
  };
  const ctx = {
    require: (name) => modules[name] || require(name),
    module: { exports: {} },
    console: { log() {} },
    setTimeout,
    clearTimeout,
  };
  vm.createContext(ctx);
  vm.runInContext(
    `${source}\nmodule.exports = { isBusy, cancelAll, waitIdle, shutdown, SHUTDOWN_TIMEOUT_MS };`,
    ctx,
  );
  return { api: ctx.module.exports, state, calls, hooks };
}

test('退出等待：空闲时立即返回，超时常量保持 3s 上限', async () => {
  const h = load();
  assert.equal(h.api.SHUTDOWN_TIMEOUT_MS, 3000);
  const result = await h.api.waitIdle();
  assert.deepEqual({ ...result }, { timedOut: false, waitedMs: result.waitedMs });
  assert.ok(result.waitedMs < 100);
});

test('退出等待：cancelAll 依次通知五个任务源，单项失败不阻断其余', () => {
  const h = load({ ffmpeg: true, disc: true });
  h.hooks.throwCancel.add('disc');
  assert.doesNotThrow(() => h.api.cancelAll());
  assert.deepEqual(h.calls, ['ffmpeg', 'recording', 'disc', 'cdrip', 'dub']);
  assert.equal(h.state.ffmpeg, false);
  // disc 取消失败时状态仍为忙，交给 shutdown 的超时兜底
  assert.equal(h.state.disc, true);
});

test('退出等待：shutdown 取消后轮询到真正空闲才返回', async () => {
  const h = load({ ffmpeg: true, recording: true, disc: true, cdrip: true, dub: true });
  // 模拟 ffmpeg/disc 需要一点时间才落地（close 回调删半成品），其余立即释放
  h.hooks.onCancel = (name, clear) => {
    if (name === 'ffmpeg' || name === 'disc') setTimeout(clear, 40);
    else clear();
  };
  const startedAt = Date.now();
  const result = await h.api.shutdown({ timeoutMs: 2000, pollMs: 10 });
  assert.equal(result.timedOut, false);
  assert.ok(Date.now() - startedAt >= 30, '必须真的等到任务落地，而不是固定 sleep 前就返回');
  assert.deepEqual(h.calls, ['ffmpeg', 'recording', 'disc', 'cdrip', 'dub']);
  assert.equal(h.api.isBusy(), false);
});

test('退出等待：任务拒绝释放时超时放行，且不会重复取消', async () => {
  const h = load({ cdrip: true });
  h.hooks.onCancel = () => {}; // 卡死：永远不释放
  const startedAt = Date.now();
  const result = await h.api.shutdown({ timeoutMs: 80, pollMs: 10 });
  assert.equal(result.timedOut, true);
  assert.ok(result.waitedMs >= 80);
  assert.ok(Date.now() - startedAt < 1000);
  assert.equal(h.api.isBusy(), true);
  assert.equal(h.calls.filter((name) => name === 'cdrip').length, 1);
});

test('退出等待：并发 shutdown 共享同一 Promise，取消只触发一次', async () => {
  const h = load({ disc: true });
  h.hooks.onCancel = (name, clear) => setTimeout(clear, 30);
  const first = h.api.shutdown({ timeoutMs: 1000, pollMs: 10 });
  const second = h.api.shutdown({ timeoutMs: 1, pollMs: 1 });
  assert.equal(first, second, 'close 与 before-quit 重入时必须复用同一次等待');
  const result = await first;
  assert.equal(result.timedOut, false);
  assert.deepEqual(h.calls, ['ffmpeg', 'recording', 'disc', 'cdrip', 'dub']);
});

test('退出等待：isBusy 查询异常按空闲处理，不会卡住退出', async () => {
  const h = load({ ffmpeg: true });
  h.hooks.busyError = true;
  const result = await h.api.waitIdle({ timeoutMs: 200, pollMs: 10 });
  assert.equal(result.timedOut, false);
});

test('退出等待：配音仅下载模型时也视为忙碌，取消会转调 dub.cancelActive', async () => {
  const h = load({ dub: true });
  assert.equal(h.api.isBusy(), true, '下载中 taskgate 必须看到忙碌');
  const result = await h.api.shutdown({ timeoutMs: 200, pollMs: 10 });
  assert.equal(result.timedOut, false);
  assert.ok(h.calls.includes('dub'), '取消列表必须包含 dub');
  assert.equal(h.state.dub, false);
});

test('单向依赖：任务模块不得 require taskgate（防循环）', () => {
  for (const file of ['ffmpeg.js', 'disc.js', 'cdrip.js', 'dub.js']) {
    const src = fs.readFileSync(path.join(repo, 'main', file), 'utf8');
    assert.ok(!/require\(['"]\.\/taskgate['"]\)/.test(src), `${file} 不得 require taskgate`);
  }
});
