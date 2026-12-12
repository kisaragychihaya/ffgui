'use strict';

// 窗口关闭拦截用的任务状态聚合层：index.js 在 close 事件里询问「是否忙」，
// 用户确认退出后调用 cancelAll() 取消全部活动任务。
// 单向依赖：本模块 require 各任务模块，各任务模块不得 require 本模块（防循环）。
const ffmpeg = require('./ffmpeg');
const disc = require('./disc');
const cdrip = require('./cdrip');
const dub = require('./dub');

// 转码/合并/截取/预览/录屏转 MP4/图片互转共用 ffmpeg 的唯一活动任务槽位
// （从入口校验/探测阶段起即为运行中）；录屏写盘、光盘抓取、CD 抓轨、字幕配音
// 各有自己的活动任务状态，dub.isBusy 同时覆盖配音任务与模型下载
function isBusy() {
  return ffmpeg.isTaskRunning()
    || ffmpeg.isRecording()
    || disc.isRunning()
    || cdrip.isRunning()
    || dub.isBusy();
}

// 依次取消全部任务：先杀 ffmpeg 子进程，再丢弃未完成的录制，
// 最后取消光盘/CD/配音（各自转调现有 cancel，负责清理自身半成品）
function cancelAll() {
  const steps = [
    ['ffmpeg', () => ffmpeg.cancelCurrentTask()],
    ['recording', () => ffmpeg.discardOpenRecords()],
    ['disc', () => disc.cancelActive()],
    ['cdrip', () => cdrip.cancelActive()],
    ['dub', () => dub.cancelActive()],
  ];
  for (const [name, run] of steps) {
    try {
      run();
    } catch (err) {
      // 单项取消失败不阻断其余任务，错误留给控制台诊断
      console.log(`[ffgui] 关闭窗口时取消 ${name} 任务失败: ${err && err.message ? err.message : err}`);
    }
  }
  console.log('[ffgui] 退出前：已取消全部运行中任务');
}

// 取消后等待各任务真正落地（ffmpeg 子进程 close 回调删半成品、写流关闭等），
// 而不是固定 sleep 一个时长。轮询 isBusy 直到空闲或超时：超时也必须放行，
// 否则一个卡死的任务会让窗口/应用永远退不掉。
const SHUTDOWN_TIMEOUT_MS = 3000;
const SHUTDOWN_POLL_MS = 50;

let shutdownPromise = null;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 轮询等待 isBusy() 变 false。isBusy 抛错按“已空闲”处理，退出流程不能被查询异常卡住。
async function waitIdle({ timeoutMs = SHUTDOWN_TIMEOUT_MS, pollMs = SHUTDOWN_POLL_MS } = {}) {
  const limit = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : SHUTDOWN_TIMEOUT_MS;
  const interval = Number.isFinite(pollMs) ? Math.max(1, pollMs) : SHUTDOWN_POLL_MS;
  const startedAt = Date.now();
  for (;;) {
    let busy = false;
    try {
      busy = Boolean(isBusy());
    } catch (err) {
      console.log(`[ffgui] 退出前查询任务状态失败，按空闲处理: ${err && err.message ? err.message : err}`);
      busy = false;
    }
    const waitedMs = Date.now() - startedAt;
    if (!busy) return { timedOut: false, waitedMs };
    if (waitedMs >= limit) {
      console.log(`[ffgui] 等待任务退出超时（${limit}ms），强制继续退出`);
      return { timedOut: true, waitedMs };
    }
    await delay(Math.min(interval, limit - waitedMs));
  }
}

// 统一退出入口：触发取消（只触发一次）并等待空闲。并发调用共享同一个 Promise，
// 防止 close / before-quit 重入时重复取消或各等各的。超时也 resolve，调用方照常退出。
function shutdown(options = {}) {
  if (shutdownPromise) return shutdownPromise;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : SHUTDOWN_TIMEOUT_MS;
  const pollMs = Number.isFinite(options.pollMs) ? options.pollMs : SHUTDOWN_POLL_MS;
  cancelAll();
  shutdownPromise = waitIdle({ timeoutMs, pollMs }).then((result) => {
    if (!result.timedOut) console.log(`[ffgui] 退出前任务已全部结束（${result.waitedMs}ms）`);
    return result;
  }).finally(() => {
    shutdownPromise = null;
  });
  return shutdownPromise;
}

module.exports = { isBusy, cancelAll, waitIdle, shutdown, SHUTDOWN_TIMEOUT_MS };
