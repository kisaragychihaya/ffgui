'use strict';

// 渲染层异步竞态测试的共用工具（不执行任何真实 DOM）：
// 从页面脚本里按函数名截取实现，放进 vm 上下文，配合 deferred Promise 模拟
// getUserMedia / 探测 / 查询的迟到回调。只依赖 Node 内置模块。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repo = path.resolve(__dirname, '..');

// 与 scripts/disc-ui.test.cjs 相同的截取思路：两个空格缩进的闭合花括号结束函数体
function extractFunction(src, name) {
  const head = new RegExp(`\\n  (?:async )?function ${name}\\(`).exec(src);
  assert.ok(head, `找不到函数 ${name}`);
  const start = head.index + 1;
  const end = src.indexOf('\n  }', start);
  assert.ok(end > start, `函数 ${name} 缺少以「\\n  }」结尾的函数体`);
  return src.slice(start, end + 4);
}

// 截取一组互相引用的函数，在同一 vm 上下文里与测试注入的 state/els/依赖一起求值
function loadFunctions(src, names, ctx) {
  vm.createContext(ctx);
  vm.runInContext(names.map((name) => extractFunction(src, name)).join('\n'), ctx);
  return ctx;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 让已经排队的微任务/宏任务落地（串行队列里常需要等一轮再断言）
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

const zhDict = JSON.parse(fs.readFileSync(path.join(repo, 'locales/zh-CN.json'), 'utf8'));

function dictLookup(dict, key) {
  let node = dict;
  for (const part of key.split('.')) {
    if (!node || typeof node !== 'object') return undefined;
    node = node[part];
  }
  return typeof node === 'string' ? node : undefined;
}

// 注入真实 zh-CN 词典，断言仍校验用户看到的原文；词典缺词时回退键名
function translator(dict = zhDict) {
  return (key, vars) => {
    let text = dictLookup(dict, key);
    if (text === undefined) return key;
    if (vars) {
      for (const [name, value] of Object.entries(vars)) text = text.split(`{{${name}}}`).join(String(value));
    }
    return text;
  };
}

// 媒体流桩：每个 track 记录是否被 stop，便于断言过期流真的被关闭
function makeStream(label, kinds = ['video']) {
  const tracks = kinds.map((kind) => ({
    kind,
    label: `${label}-${kind}`,
    stopped: false,
    stop() { this.stopped = true; },
  }));
  return {
    label,
    tracks,
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
    getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
  };
}

module.exports = {
  repo, extractFunction, loadFunctions, deferred, flush, translator,
  dictLookup, zhDict, makeStream,
};
