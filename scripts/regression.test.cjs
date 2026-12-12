// 运行：npm test。需要 ffmpeg（libx264/AAC/libmp3lame/FLAC/subtitles）及 ffprobe。
// 也可用 FFMPEG、FFPROBE 指定二进制；测试媒体只写入独立临时目录。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const repo = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffgui-regression-'));
const ffmpeg = process.env.FFMPEG || 'ffmpeg';
const ffprobe = process.env.FFPROBE || 'ffprobe';
const source = fs.readFileSync(path.join(repo, 'main/ffmpeg.js'), 'utf8');
const quiet = { log() {} };
function load(overrides = {}) {
  // fs 覆盖只给录屏用例用（模拟 createWriteStream / rename 失败），其余走真实 fs
  const { fs: fsOverride, ...childOverrides } = overrides;
  const childProcess = {
    ...cp,
    execFile: (_, ...args) => cp.execFile(ffmpeg, ...args),
    spawn: (_, ...args) => cp.spawn(ffmpeg, ...args),
    ...childOverrides,
  };
  const ctx = {
    require: (n) => n === 'electron'
      ? { app: { isPackaged: false, getAppPath: () => repo, getPath: () => temp } }
      : n === 'child_process' ? childProcess
        // 主进程文案走 locales/<lng>.json；vm 沙箱里的相对 require 需按仓库根解析
        : n === './i18n' ? require(path.join(repo, 'main', 'i18n.js'))
          : n === 'fs' ? fsOverride || fs
            : require(n),
    process, console: quiet, module: { exports: {} },
    Buffer, setTimeout, clearTimeout, setImmediate,
  };
  vm.createContext(ctx);
  vm.runInContext(source + '\nmodule.exports = {buildArgs, buildClipArgs, buildMergeArgs, buildOutputPath, '
    + 'pathKey, probeFile, validateAudioSelection, runFfmpegTask, runJob, runSingleFileConversion, '
    + 'cancelCurrentTask, isTaskRunning, resetCancel, isCancelled, isRecording, startRecord, '
    + 'writeRecordChunk, finishRecord, discardRecord, discardOpenRecords, remuxRecordInPlace, getCapabilities, clearCapsCache, probeMediaFiles, captureFrameToFile, beginFfmpegTask, endFfmpegTask, fileUrlForPath};', ctx);
  return ctx.module.exports;
}
const api = load();
function execute(args, success = true) {
  const r = cp.spawnSync(ffmpeg, args, { encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  if (success) assert.equal(r.status, 0, r.error?.message || r.stderr);
  return r;
}
function probe(file) {
  return JSON.parse(cp.execFileSync(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]));
}
function audios(file) { return probe(file).streams.filter((s) => s.codec_type === 'audio'); }
function dims(file) {
  const v = probe(file).streams.find((s) => s.codec_type === 'video');
  return [v.width, v.height];
}
// 取指定位置的像素（RGB），用于验证 crop 的 x/y 偏移真的生效（尺寸正确不代表区域正确）
function pixelAt(file, x, y) {
  const [w] = dims(file);
  const buf = cp.execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-frames:v', '1',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 4 * 1024 * 1024 });
  assert.ok(buf.length >= w * 3, '必须实际解码出画面');
  const i = (y * w + x) * 3;
  return [buf[i], buf[i + 1], buf[i + 2]];
}
// 编码有损，纯色也会有少量偏差，逐通道允许小误差
function nearPixel(file, x, y, expect, tol = 4) {
  const px = pixelAt(file, x, y);
  expect.forEach((v, i) => assert.ok(Math.abs(px[i] - v) <= tol,
    `像素 (${x},${y}) 通道 ${i} 期望 ${v}±${tol}，实际 ${px[i]}`));
  return px;
}
function decode(file, track, start = 0.2, duration = 0.3) {
  return cp.execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-ss', String(start), '-map', `0:a:${track}`,
    '-t', String(duration), '-ac', '1', '-ar', '8000', '-f', 'f32le', '-'], { maxBuffer: 8 * 1024 * 1024 });
}
function rms(bytes) {
  let energy = 0;
  for (let i = 0; i < bytes.length; i += 4) energy += bytes.readFloatLE(i) ** 2;
  assert.ok(bytes.length > 0, '必须实际解码出音频');
  return Math.sqrt(energy / (bytes.length / 4));
}
function frequency(bytes) {
  let crossings = 0;
  for (let i = 4; i < bytes.length; i += 4) {
    if (bytes.readFloatLE(i - 4) <= 0 && bytes.readFloatLE(i) > 0) crossings++;
  }
  return crossings / (bytes.length / 4 / 8000);
}
const dual = path.join(temp, 'dual.mkv');
const silent = path.join(temp, 'silent.mp4');
const audio = path.join(temp, 'audio.m4a');
const subtitle = path.join(temp, 'normal.srt');
let dualProbe, silentProbe, audioProbe;
before(async () => {
  execute(['-hide_banner', '-n', '-f', 'lavfi', '-i', 'color=s=160x120:r=10:d=1.2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.2',
    '-f', 'lavfi', '-i', 'sine=frequency=880:duration=1.2',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-g', '1', '-c:a', 'aac',
    '-metadata:s:a:0', 'language=jpn', '-metadata:s:a:1', 'language=eng',
    '-disposition:a:0', '0', '-disposition:a:1', 'default', dual]);
  execute(['-hide_banner', '-n', '-i', dual, '-map', '0:v:0', '-c', 'copy', silent]);
  execute(['-hide_banner', '-n', '-i', dual, '-map', '0:a:0', '-c', 'copy', audio]);
  fs.writeFileSync(subtitle, '1\n00:00:00,000 --> 00:00:01,000\nHello\n');
  [dualProbe, silentProbe, audioProbe] = await Promise.all([dual, silent, audio].map(api.probeFile));
});
after(() => {
  if (process.env.KEEP_TEST_MEDIA) console.log('测试媒体：', temp);
  else fs.rmSync(temp, { recursive: true, force: true });
});

test('转码：MKV/MP4 的复制和 AAC 重编码均保留两条独立音轨及语言、默认轨', async (t) => {
  for (const format of ['mkv', 'mp4']) for (const acodec of ['copy', 'aac']) {
    await t.test(`${format}/${acodec}`, () => {
      const out = path.join(temp, `convert-${acodec}.${format}`);
      execute(api.buildArgs({ format, vcodec: 'copy', acodec }, dual, out));
      const tracks = audios(out);
      assert.equal(tracks.length, 2);
      assert.deepEqual(tracks.map((s) => s.tags.language), ['jpn', 'eng']);
      assert.deepEqual(tracks.map((s) => s.disposition.default), [0, 1]);
      assert.ok(Math.abs(frequency(decode(out, 0)) - 440) < 12);
      assert.ok(Math.abs(frequency(decode(out, 1)) - 880) < 12);
    });
  }
});

test('MKV 转码和截取保留两条字幕及附件，截取保留全部音轨', () => {
  const input = path.join(temp, 'with-subs.mkv');
  const attachment = path.join(temp, 'attachment.txt');
  fs.writeFileSync(attachment, '附件回归测试');
  execute(['-n', '-i', dual, '-i', subtitle, '-map', '0', '-map', '1:0', '-map', '1:0',
    '-c', 'copy', '-attach', attachment, '-metadata:s:t:0', 'mimetype=text/plain', input]);
  for (const mode of ['convert', 'clip']) {
    const out = path.join(temp, `with-subs-${mode}.mkv`);
    execute(mode === 'clip' ? api.buildClipArgs({ input, start: 0.1, end: 0.8 }, out)
      : api.buildArgs({ format: 'mkv', vcodec: 'copy', acodec: 'copy' }, input, out));
    const ss = probe(out).streams;
    assert.equal(ss.filter((s) => s.codec_type === 'audio').length, 2);
    assert.equal(ss.filter((s) => s.codec_type === 'subtitle').length, 2);
    assert.equal(ss.filter((s) => s.codec_type === 'attachment').length, 1);
  }
});

test('无音频、禁音、纯音频、GIF 输出不受全部音轨映射影响', () => {
  for (const [name, input, job, expected] of [
    ['silent.mp4', silent, { format: 'mp4', vcodec: 'copy', acodec: 'copy' }, ['video']],
    ['muted.mp4', dual, { format: 'mp4', vcodec: 'copy', acodec: 'none' }, ['video']],
    ['all.m4a', dual, { format: 'm4a', vcodec: 'none', acodec: 'aac' }, ['audio', 'audio']],
    ['animation.gif', dual, { format: 'gif', vcodec: 'auto', acodec: 'none' }, ['video']],
  ]) {
    const out = path.join(temp, `mode-${name}`);
    execute(api.buildArgs(job, input, out));
    assert.deepEqual(probe(out).streams.map((s) => s.codec_type), expected);
  }
});

test('单音轨格式拒绝隐式丢轨，选择第 2 轨可导出且确实是 880 Hz', async () => {
  for (const format of ['mp3', 'wav', 'flac', 'flv']) {
    assert.throws(() => api.validateAudioSelection({ format }, [dualProbe]), /明确选轨|填写/);
  }
  for (const format of ['mp3', 'wav', 'flac']) {
    const events = [];
    const sender = { isDestroyed: () => false, send: (_, e) => events.push(e) };
    const result = await api.runJob(sender, { inputs: [dual], outputDir: temp, format, vcodec: 'none', acodec: 'auto', audioTrack: 2 });
    assert.equal(result.done, 1, JSON.stringify(events));
    const out = events.find((e) => e.type === 'file-done').output;
    assert.equal(audios(out).length, 1);
    const hz = frequency(decode(out, 0));
    assert.ok(Math.abs(hz - 880) < 12, `${format}: ${hz} Hz，${out}`);
  }
  assert.throws(() => api.validateAudioSelection({ format: 'mkv', audioTrack: 3 }, [dualProbe]), /没有第 3/);
  assert.throws(() => api.validateAudioSelection({ format: 'mkv', audioTrack: 1.5 }, [dualProbe]), /整数/);
  const events = [];
  const result = await api.runJob({ isDestroyed: () => false, send: (_, e) => events.push(e) },
    { inputs: [dual], outputDir: temp, format: 'mp3', vcodec: 'none', acodec: 'auto' });
  assert.equal(result.done, 0);
  assert.equal(events.some((e) => e.type === 'file-start'), false);
  assert.match(events[0].error, /填写/);
});

test('输出避开所有源文件、历史输出和批内同名目标；执行时 -n 保护后来出现的文件', async () => {
  const dir = path.join(temp, 'collision');
  fs.mkdirSync(dir);
  const a = path.join(dir, 'same.mkv'), b = path.join(dir, 'same.mp4');
  fs.copyFileSync(dual, a); fs.copyFileSync(silent, b);
  const originals = [fs.readFileSync(a), fs.readFileSync(b)];
  const events = [];
  const result = await api.runJob({ isDestroyed: () => false, send: (_, e) => events.push(e) },
    { inputs: [a, b], format: 'mp4', vcodec: 'copy', acodec: 'copy' });
  assert.equal(result.done, 2, JSON.stringify(events));
  assert.ok(fs.readFileSync(a).equals(originals[0]));
  assert.ok(fs.readFileSync(b).equals(originals[1]));
  const reserved = new Set([api.pathKey(a), api.pathKey(b)]);
  const first = api.buildOutputPath(a, dir, 'mp4', reserved);
  const second = api.buildOutputPath(a, dir, 'mp4', reserved);
  assert.notEqual(first, second);
  fs.writeFileSync(first, '在命令启动前出现的文件');
  const protectedBytes = fs.readFileSync(first);
  const refused = execute(api.buildArgs({ format: 'mp4', vcodec: 'copy', acodec: 'copy' }, a, first), false);
  assert.ok(fs.readFileSync(first).equals(protectedBytes));
  assert.match(refused.stderr, /already exists|Not overwriting/);
});

test('多音轨合并：逐轨音频正确，视频缺轨及纯音频段补静音；字幕输入不扰乱索引', () => {
  const task = api.buildMergeArgs({ inputs: [dual, silent, audio], format: 'mkv', outputDir: temp,
    subtitle: { path: subtitle, mode: 'embed' } }, [dualProbe, silentProbe, audioProbe], true);
  execute(task.args);
  const out = task.args.at(-1);
  assert.equal(audios(out).length, 2);
  assert.deepEqual(audios(out).map((s) => s.tags.language), ['jpn', 'eng']);
  assert.equal(probe(out).streams.filter((s) => s.codec_type === 'subtitle').length, 1);
  const duration = Number(probe(out).format.duration);
  assert.ok(duration > 3.5 && duration < 4, `输出时长 ${duration}`);
  assert.ok(Math.abs(frequency(decode(out, 1)) - 880) < 12);
  assert.ok(rms(decode(out, 1, 1.6)) < 0.001);
  assert.ok(rms(decode(out, 1, 2.8)) < 0.001);
  assert.ok(rms(decode(out, 0, 2.8)) > 0.02);
});

test('纯音频多轨 M4A 合并、指定第 2 轨和全静音视频合并', async () => {
  const dualAudio = path.join(temp, 'dual-audio.m4a');
  execute(['-n', '-i', dual, '-map', '0:a', '-c', 'copy', dualAudio]);
  const p = await api.probeFile(dualAudio);
  for (const [inputs, probes, format, audioTrack, count] of [
    [[dualAudio, audio], [p, audioProbe], 'm4a', '', 2],
    [[dualAudio, audio], [p, audioProbe], 'mp3', 2, 1],
    [[silent, silent], [silentProbe, silentProbe], 'mp4', '', 1],
  ]) {
    const task = api.buildMergeArgs({ inputs, format, outputDir: temp, audioTrack }, probes, true);
    execute(task.args);
    assert.equal(audios(task.args.at(-1)).length, count);
  }
});

test('字幕烧录路径：空格、中文、单引号及滤镜特殊字符', () => {
  const names = ["it's.srt", '中文 空格.srt'];
  if (process.platform !== 'win32') names.push(" it's: [x],;\\字幕 .srt");
  for (const name of names) {
    const sub = path.join(temp, name);
    fs.copyFileSync(subtitle, sub);
    const task = api.buildMergeArgs({ inputs: [dual], format: 'mkv', outputDir: temp,
      subtitle: { path: sub, mode: 'burn' } }, [dualProbe], true);
    execute(task.args);
    assert.equal(audios(task.args.at(-1)).length, 2);
  }
});

test('进度跨块甚至逐字节到达仍保留时间、速度和文件名', async () => {
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  const mock = load({ spawn: () => child });
  const events = [];
  const pending = mock.runFfmpegTask({ args: [], index: 0, label: dual, output: 'test',
    getDuration: () => 10, send: (e) => events.push(e), taskName: '测试' });
  for (const c of 'out_time=00:00:05.000000\nspeed=1x\nprogress=continue\n') child.stdout.emit('data', Buffer.from(c));
  child.stdout.emit('data', Buffer.from('out_time=00:00:10.000000\nprogress=end\n'));
  child.emit('close', 0);
  await pending;
  const progress = events.filter((e) => e.type === 'progress');
  assert.deepEqual(progress.map((e) => e.percent), [50, 99]);
  assert.equal(progress[0].speed, '1x');
  assert.equal(progress[0].input, dual);
  assert.equal(progress[1].speed, '');
  assert.equal(progress[1].done, true);
});

test('拒绝覆盖即使返回退出码 0，也不能误报任务完成', async () => {
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  const mock = load({ spawn: () => child });
  const events = [];
  const pending = mock.runFfmpegTask({ args: [], index: 0, label: dual, output: dual,
    getDuration: () => 1, send: (e) => events.push(e), taskName: '测试' });
  child.stderr.emit('data', Buffer.from(`File '${dual}' already exists. Exiting.\n`));
  child.emit('close', 0);
  assert.equal((await pending).ok, false);
  assert.equal(events.some((e) => e.type === 'file-done'), false);
  assert.match(events.find((e) => e.type === 'file-error').error, /already exists/);
});

test('取消任务时删除本次产生的半成品，不误删任务开始前已存在的文件', async () => {
  const dir = path.join(temp, 'cancel');
  fs.mkdirSync(dir, { recursive: true });
  // 子进程 mock：EventEmitter + kill()，与 load({spawn:()=>child}) 的既有用法一致
  const mockChild = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    return child;
  };
  const start = (mock, output, events = []) => mock.runFfmpegTask({
    args: [], index: 0, label: dual, output, getDuration: () => 10,
    send: (e) => events.push(e), taskName: '测试',
  });
  // 1. 取消时已写出的半成品被删除，返回值仍是 cancelled
  const partial = path.join(dir, 'partial.mkv');
  {
    const child = mockChild();
    const mock = load({ spawn: () => child });
    const events = [];
    const pending = start(mock, partial, events);
    fs.writeFileSync(partial, '半成品数据');
    mock.cancelCurrentTask();
    assert.equal(child.killed, true, '取消应结束子进程');
    child.emit('close', 1);
    const result = await pending;
    // 结果对象由 vm 上下文创建，逐字段比较而不是 deepEqual
    assert.equal(result.ok, false);
    assert.equal(result.cancelled, true);
    assert.equal(fs.existsSync(partial), false, '取消后必须删除半成品输出');
    assert.equal(events.some((e) => e.type === 'file-done'), false);
    assert.match(events.find((e) => e.type === 'file-error').error, /已取消/);
  }
  // 2. 任务开始前已存在的同名文件在取消时不能被误删
  const existing = path.join(dir, 'existing.mkv');
  fs.writeFileSync(existing, '任务开始前的文件');
  {
    const child = mockChild();
    const mock = load({ spawn: () => child });
    const pending = start(mock, existing);
    mock.cancelCurrentTask();
    child.emit('close', 1);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.cancelled, true);
    assert.equal(fs.readFileSync(existing, 'utf8'), '任务开始前的文件', '不得删除任务启动前已存在的文件');
  }
  // 3. 输出文件从未生成（或 output 为空）时取消也不能抛错
  for (const output of [path.join(dir, 'never-created.mkv'), '']) {
    const child = mockChild();
    const mock = load({ spawn: () => child });
    const pending = start(mock, output);
    mock.cancelCurrentTask();
    child.emit('close', 1);
    const result = await pending;
    assert.equal(result.ok, false, `output=${JSON.stringify(output)}`);
    assert.equal(result.cancelled, true, `output=${JSON.stringify(output)}`);
  }
  // 4. 正常完成保留输出；一般失败的行为保持不变（仍不清理）
  for (const [name, code, ended, ok] of [['ok.mkv', 0, true, true], ['fail.mkv', 1, false, false]]) {
    const file = path.join(dir, name);
    const child = mockChild();
    const mock = load({ spawn: () => child });
    const pending = start(mock, file);
    fs.writeFileSync(file, name === 'ok.mkv' ? '完整输出' : '失败残留');
    if (ended) child.stdout.emit('data', Buffer.from('progress=end\n'));
    else child.stderr.emit('data', Buffer.from('Conversion failed!\n'));
    child.emit('close', code);
    const result = await pending;
    assert.equal(result.ok, ok, `${name} 结果应为 ${ok}`);
    assert.equal(fs.existsSync(file), true, `${name} 不应被删除`);
  }
});

// 全局 FFmpeg 任务槽位：同一时刻只允许一个任务，句柄与取消标记按任务隔离
function mockChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

test('任务互斥：第二个并发任务被拒绝且不再 spawn，首个结束后才可再启动', async () => {
  const children = [];
  const mock = load({ spawn: () => { const child = mockChild(); children.push(child); return child; } });
  const events = [];
  const start = (label) => mock.runFfmpegTask({
    args: [], index: 0, label, output: path.join(temp, `mutex-${label}.mkv`),
    getDuration: () => 10, send: (e) => events.push(e), taskName: '测试',
  });

  const first = start('first');
  assert.equal(mock.isTaskRunning(), true, '任务启动后立即可见');
  assert.equal(children.length, 1);

  const second = await start('second');
  assert.equal(second.ok, false, '第二个任务必须被拒绝');
  assert.equal(second.busy, true, '拒绝原因须标记 busy');
  assert.equal(children.length, 1, '被拒绝的任务不得 spawn 子进程');
  assert.ok(events.some((e) => e.type === 'file-error' && /FFmpeg/.test(e.error)),
    '被拒绝方须收到本地化错误事件');

  children[0].stdout.emit('data', Buffer.from('progress=end\n'));
  children[0].emit('close', 0);
  assert.equal((await first).ok, true);
  assert.equal(mock.isTaskRunning(), false, '任务结束后释放槽位');

  const third = start('third');
  assert.equal(children.length, 2, '首个任务结束后应允许新任务');
  assert.equal(mock.isTaskRunning(), true);
  children[1].stdout.emit('data', Buffer.from('progress=end\n'));
  children[1].emit('close', 0);
  assert.equal((await third).ok, true);
});

test('旧任务迟到的 close 不影响新任务的句柄与运行状态', async () => {
  const children = [];
  const mock = load({ spawn: () => { const child = mockChild(); children.push(child); return child; } });
  const start = (name) => mock.runFfmpegTask({
    args: [], index: 0, label: name, output: path.join(temp, `${name}.mkv`),
    getDuration: () => 1, send: () => {}, taskName: '测试',
  });

  const first = start('old-task');
  const oldChild = children[0];
  oldChild.stdout.emit('data', Buffer.from('progress=end\n'));
  oldChild.emit('close', 0);
  assert.equal((await first).ok, true);
  assert.equal(mock.isTaskRunning(), false);

  const second = start('new-task');
  const newChild = children[1];
  assert.equal(mock.isTaskRunning(), true);
  // 模拟旧子进程再次派发 close（迟到/重复事件）
  oldChild.emit('close', 1);
  assert.equal(mock.isTaskRunning(), true, '旧任务 close 不得清空新任务状态');

  mock.cancelCurrentTask();
  assert.equal(newChild.killed, true, '取消必须作用在新任务子进程');
  assert.equal(oldChild.killed, false, '旧任务子进程不应被再次取消');

  newChild.emit('close', 1);
  const result = await second;
  assert.equal(result.cancelled, true);
  assert.equal(mock.isTaskRunning(), false);
});

test('取消标记只属于当前任务，不污染后续任务', async () => {
  const children = [];
  const mock = load({ spawn: () => { const child = mockChild(); children.push(child); return child; } });
  const start = (name) => mock.runFfmpegTask({
    args: [], index: 0, label: name, output: path.join(temp, `${name}-cancel.mkv`),
    getDuration: () => 1, send: () => {}, taskName: '测试',
  });

  const first = start('cancelled');
  mock.cancelCurrentTask();
  assert.equal(children[0].killed, true);
  children[0].emit('close', 1);
  assert.equal((await first).cancelled, true);
  assert.equal(mock.isCancelled(), false, '任务结束后不再残留取消标记');

  const second = start('fresh');
  assert.equal(mock.isCancelled(), false, '新任务必须从干净状态开始');
  children[1].stdout.emit('data', Buffer.from('progress=end\n'));
  children[1].emit('close', 0);
  const result = await second;
  assert.equal(result.ok, true, '上一任务的取消不得让新任务误判为已取消');
  assert.equal(result.cancelled, undefined);
});

test('探测/初始化阶段即视为运行中，取消后不再 spawn 子进程', async () => {
  const probeCallbacks = [];
  let spawnCalls = 0;
  const mock = load({
    execFile: (_file, _args, _opts, cb) => { probeCallbacks.push(cb); },
    spawn: () => { spawnCalls += 1; throw new Error('探测阶段取消后不应 spawn'); },
  });
  const events = [];
  const job = { format: 'mp4', vcodec: 'copy', acodec: 'copy' };
  const pending = mock.runSingleFileConversion({
    job,
    input: dual,
    output: path.join(temp, 'probe-cancel.mp4'),
    send: (e) => events.push(e),
  });

  assert.equal(probeCallbacks.length, 1, '任务入口应先进入探测');
  assert.equal(mock.isTaskRunning(), true, '探测阶段必须报告运行中');

  const rejected = await mock.runSingleFileConversion({
    job, input: dual, output: path.join(temp, 'probe-busy.mp4'), send: () => {},
  });
  assert.equal(rejected.busy, true, '探测期间并发任务必须被拒');
  assert.equal(rejected.ok, false);

  mock.cancelCurrentTask();
  // 探测返回可识别的音视频流，随后应被取消标记拦截
  probeCallbacks[0](null, '',
    'Duration: 00:00:10.00\nStream #0:0: Video: h264, yuv420p, 160x120\nStream #0:1: Audio: aac, 44100 Hz\n');
  const result = await pending;
  assert.equal(result.cancelled, true, '探测阶段取消必须返回取消结果');
  assert.equal(spawnCalls, 0, '取消发生在探测阶段时不得启动子进程');
  assert.equal(mock.isTaskRunning(), false, '任务结束后释放槽位');
  assert.equal(events.some((e) => e.type === 'file-start'), false, '未 spawn 不应发 file-start');
});

// ---------- 能力探测 / 有界并发（vm + mock execFile） ----------

const CAPS_CACHE = path.join(temp, 'ffmpeg-caps.json');
const CAPS_VERSION = 'ffmpeg version 7.1-test Copyright (c) 2000-2026';
const CAPS_HWACCELS = 'Hardware acceleration methods:\nvulkan\nd3d11va\n';
const CAPS_ENCODERS = [
  'Encoders:',
  ' V..... = Video',
  ' A..... = Audio',
  ' ------',
  ' V....D libx264              libx264 H.264 / AVC',
  ' V....D h264_nvenc           NVIDIA NVENC H.264 encoder',
  ' V....D hevc_nvenc           NVIDIA NVENC hevc encoder',
  ' V....D h264_qsv             Intel Quick Sync H.264 encoder',
  ' V....D h264_amf             AMD AMF H.264 encoder',
  ' V....D h264_vaapi           VAAPI H.264 encoder',
  ' A....D aac                  AAC encoder',
].join('\n');
const CAPS_FORMATS = [
  'File formats:',
  ' D.. = Demuxing supported',
  ' .E. = Muxing supported',
  ' -------',
  ' DE matroska,webm    Matroska / WebM',
  '  E mp4              MP4 (MPEG-4 Part 14)',
].join('\n');
const HW_NAMES = ['h264_nvenc', 'hevc_nvenc', 'h264_qsv', 'h264_amf', 'h264_vaapi'];

// 能力探测用的假 execFile：按参数回固定输出并统计调用次数
function capsExecFile(calls) {
  return (_file, args, _opts, cb) => {
    let stdout = '';
    let stderr = '';
    if (args.includes('-c:v')) calls.test += 1;
    else if (args.includes('-version')) { calls.version += 1; stdout = `${CAPS_VERSION}\n`; }
    else if (args.includes('-hwaccels')) { calls.hwaccels += 1; stderr = CAPS_HWACCELS; }
    else if (args.includes('-encoders')) { calls.encoders += 1; stdout = CAPS_ENCODERS; }
    else { calls.formats += 1; stdout = CAPS_FORMATS; }
    setImmediate(() => cb(null, stdout, stderr));
  };
}

async function waitFor(predicate, label = '条件') {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`等待${label}超时`);
}

test('能力探测：并发 getCapabilities 只完整探测一次，之后命中缓存只校验版本', async () => {
  fs.rmSync(CAPS_CACHE, { force: true });
  const calls = { version: 0, hwaccels: 0, encoders: 0, formats: 0, test: 0 };
  const mock = load({ execFile: capsExecFile(calls) });

  const [a, b, c] = await Promise.all([
    mock.getCapabilities(), mock.getCapabilities(), mock.getCapabilities(),
  ]);
  assert.equal(a, b, '并发调用必须共用同一次探测');
  assert.equal(b, c);
  assert.deepEqual(calls, { version: 1, hwaccels: 1, encoders: 1, formats: 1, test: HW_NAMES.length });
  assert.equal(a.version, '7.1-test Copyright (c) 2000-2026');
  assert.deepEqual([...a.hwaccels], ['vulkan', 'd3d11va']);
  assert.deepEqual([...a.encoders.video].map((e) => e.name),
    ['libx264', ...HW_NAMES]);
  assert.deepEqual([...a.muxers].map((m) => m.name), ['matroska', 'webm', 'mp4']);
  assert.equal(JSON.parse(fs.readFileSync(CAPS_CACHE, 'utf8')).cacheVersion, 4);

  // 串行第二次：缓存版本一致，只跑 -version 校验，不再试编码
  const again = await mock.getCapabilities();
  assert.equal(again.version, a.version);
  assert.deepEqual(calls, { version: 2, hwaccels: 1, encoders: 1, formats: 1, test: HW_NAMES.length });
  assert.deepEqual(fs.readdirSync(temp).filter((n) => n.startsWith('ffmpeg-caps.json.')), [],
    '原子写缓存不得留下临时文件');
  fs.rmSync(CAPS_CACHE, { force: true });
});

test('能力探测：clearCapsCache 后旧探测不写缓存，下一次调用重新探测', async () => {
  fs.rmSync(CAPS_CACHE, { force: true });
  const baseCalls = [];
  let autoAnswer = false;
  const answer = ({ args, cb }, tag) => {
    if (args.includes('-version')) return cb(null, `ffmpeg version ${tag}\n`, '');
    if (args.includes('-hwaccels')) return cb(null, '', CAPS_HWACCELS);
    if (args.includes('-encoders')) return cb(null, CAPS_ENCODERS, '');
    return cb(null, CAPS_FORMATS, '');
  };
  const mock = load({
    execFile: (_file, args, _opts, cb) => {
      if (args.includes('-c:v')) {
        setImmediate(() => cb(null, '', ''));
        return;
      }
      if (autoAnswer) {
        setImmediate(() => answer({ args, cb }, 'new-gen'));
        return;
      }
      baseCalls.push({ args, cb });
    },
  });

  const first = mock.getCapabilities();
  await waitFor(() => baseCalls.length === 4, '第一代探测发起');
  assert.equal(mock.clearCapsCache(), true);
  assert.equal(fs.existsSync(CAPS_CACHE), false, '清理后缓存文件要删掉');

  const second = mock.getCapabilities();
  await waitFor(() => baseCalls.length === 8, '清理后重新探测');
  assert.equal(fs.existsSync(CAPS_CACHE), false, '第二代探测完成前不应有缓存');

  // 先让旧代返回：原调用者拿到旧结果，但不得写回缓存
  baseCalls.slice(0, 4).forEach((entry) => answer(entry, 'old-gen'));
  const oldCaps = await first;
  assert.equal(oldCaps.version, 'old-gen');
  assert.ok(!fs.existsSync(CAPS_CACHE), '清理前发起的探测不得写回缓存');

  baseCalls.slice(4, 8).forEach((entry) => answer(entry, 'new-gen'));
  const newCaps = await second;
  assert.equal(newCaps.version, 'new-gen');
  assert.equal(JSON.parse(fs.readFileSync(CAPS_CACHE, 'utf8')).version, 'new-gen');

  // 之后再调用直接命中新缓存（只校验版本）
  autoAnswer = true;
  const third = await mock.getCapabilities();
  assert.equal(third.version, 'new-gen');
  fs.rmSync(CAPS_CACHE, { force: true });
});

test('硬件编码器试编码：峰值并发不超过 2，broken 标记落在正确的编码器上', async () => {
  fs.rmSync(CAPS_CACHE, { force: true });
  // 完成顺序与输入顺序相反：结果若按完成顺序回填，broken 会标错人
  const delays = { h264_nvenc: 20, hevc_nvenc: 15, h264_qsv: 10, h264_amf: 5, h264_vaapi: 1 };
  let inFlight = 0;
  let peak = 0;
  const tested = [];
  const mock = load({
    execFile: (_file, args, _opts, cb) => {
      if (!args.includes('-c:v')) {
        if (args.includes('-version')) return setImmediate(() => cb(null, `${CAPS_VERSION}\n`, ''));
        if (args.includes('-hwaccels')) return setImmediate(() => cb(null, '', CAPS_HWACCELS));
        if (args.includes('-encoders')) return setImmediate(() => cb(null, CAPS_ENCODERS, ''));
        return setImmediate(() => cb(null, CAPS_FORMATS, ''));
      }
      const name = args[args.indexOf('-c:v') + 1];
      tested.push(name);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      setTimeout(() => {
        inFlight -= 1;
        cb(name === 'h264_amf' ? new Error('no device') : null, '', '');
      }, delays[name]);
    },
  });

  const caps = await mock.getCapabilities();

  assert.equal(peak, 2, '试编码并发上限为 2');
  assert.equal(tested.length, HW_NAMES.length);
  assert.deepEqual([...tested].sort(), HW_NAMES.slice().sort());
  assert.deepEqual([...caps.encoders.video.filter((e) => e.broken)].map((e) => e.name),
    ['h264_amf'], 'broken 必须跟着编码器走，不能按完成顺序错位');
  assert.deepEqual([...caps.encoders.video].map((e) => e.name), ['libx264', ...HW_NAMES]);
  fs.rmSync(CAPS_CACHE, { force: true });
});

test('媒体探测：并发不超过 4、结果顺序与输入一致，合并/探测 IPC 走同一实现', async () => {
  const files = Array.from({ length: 9 }, (_, i) => path.join(temp, `probe-order-${i}.mkv`));
  let inFlight = 0;
  let peak = 0;
  const mock = load({
    execFile: (_file, args, _opts, cb) => {
      const file = args[args.indexOf('-i') + 1];
      const index = Number(/probe-order-(\d+)\.mkv$/.exec(file)[1]);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      // 完成顺序与输入顺序相反
      setTimeout(() => {
        inFlight -= 1;
        cb(null, '', `Duration: 00:00:0${index + 1}.00\n`
          + 'Stream #0:0: Video: h264, yuv420p, 160x120\n'
          + 'Stream #0:1: Audio: aac, 44100 Hz\n');
      }, 10 - index);
    },
  });

  const infos = await mock.probeMediaFiles(files);

  assert.equal(infos.length, files.length);
  assert.equal(peak, 4, '媒体探测并发上限为 4');
  infos.forEach((info, i) => {
    assert.equal(info.file, files[i], `第 ${i} 项必须是第 ${i} 个输入`);
    assert.equal(info.duration, i + 1);
    assert.equal(info.hasVideo, true);
    assert.equal(info.hasAudio, true);
  });
  // 合并入口与 probeMedia IPC 都改用有界探测（不再 Promise.all 全开）
  assert.match(source, /mapWithConcurrency\(job\.inputs, PROBE_CONCURRENCY, probeFile\)/);
  assert.match(source, /ipcMain\.handle\('ffgui:probeMedia', \(_event, files\) => probeMediaFiles\(files\)\)/);
});

test('能力缓存：写入失败清理临时文件，调用方仍拿到探测结果', async () => {
  fs.rmSync(CAPS_CACHE, { force: true });
  const calls = { version: 0, hwaccels: 0, encoders: 0, formats: 0, test: 0 };
  const mock = load({
    execFile: capsExecFile(calls),
    fs: {
      ...fs,
      renameSync: () => { throw new Error('EPERM: 模拟 rename 失败'); },
    },
  });

  const caps = await mock.getCapabilities();

  assert.equal(caps.version, '7.1-test Copyright (c) 2000-2026');
  assert.equal(calls.encoders, 1);
  assert.deepEqual(fs.readdirSync(temp).filter((n) => n.startsWith('ffmpeg-caps.json.')), [],
    '写失败必须删掉临时文件');
  assert.equal(fs.existsSync(CAPS_CACHE), false, '写失败不应留下主缓存文件');
});

function extractFunction(src, name) {
  const start = src.indexOf('  function ' + name + '(');
  assert.ok(start >= 0);
  return src.slice(start, src.indexOf('\n  }', start) + 4);
}
test('前端进度回调在正常事件及缺省文件名时均不抛错', () => {
  const src = fs.readFileSync(path.join(repo, 'html/js/convert.js'), 'utf8');
  const start = src.indexOf('((evt) => {', src.indexOf('async function startConvert')) + 1;
  const end = src.indexOf('\n    });', start);
  const ctx = { els: { progressBar: { style: {} }, status: {} }, state: { files: [dual] }, job: { inputs: [dual] },
    setFileStatus() {}, formatSeconds: String, log() {} };
  vm.createContext(ctx);
  vm.runInContext(extractFunction(src, 'baseName') + '\nvar handler=' + src.slice(start, end) + '\n}', ctx);
  for (const input of [dual, undefined]) {
    ctx.handler({ type: 'progress', index: 0, input, percent: 50, time: 5, duration: 10 });
    assert.match(ctx.els.status.textContent, /dual.mkv.*50%/);
  }
});

test('截取保留毫秒时间，跨分钟进位和小于 1 秒的区间正确', () => {
  const src = fs.readFileSync(path.join(repo, 'html/js/clip.js'), 'utf8');
  const stub = () => ({ value: '', classList: { remove() {} } });
  const ctx = { state: { duration: 100 }, els: { sliderStart: stub(), sliderEnd: stub(), inputStart: stub(),
    inputEnd: stub(), sliders: { style: { setProperty() {} } } } };
  vm.createContext(ctx);
  vm.runInContext(['formatTime', 'parseTime', 'setRange'].map((n) => extractFunction(src, n)).join('\n'), ctx);
  ctx.setRange(0.5, 1.8);
  assert.equal(ctx.parseTime(ctx.els.inputStart.value), 0.5);
  assert.equal(ctx.parseTime(ctx.els.inputEnd.value), 1.8);
  ctx.setRange(0.1, 0.9);
  assert.equal(ctx.parseTime(ctx.els.inputEnd.value) - ctx.parseTime(ctx.els.inputStart.value), 0.8);
  assert.equal(ctx.formatTime(59.9999), '0:01:00.000');
  const html = fs.readFileSync(path.join(repo, 'html/clip.html'), 'utf8');
  for (const id of ['slider-start', 'slider-end']) assert.match(html, new RegExp(`id="${id}"[^>]*step="0.001"`));
});

test('主题：所有页面先加载 theme.js，样式与 preload 暴露主题 API', () => {
  for (const page of ['index', 'convert', 'merge', 'clip', 'record', 'disc']) {
    const html = fs.readFileSync(path.join(repo, `html/${page}.html`), 'utf8');
    const themeIdx = html.indexOf('js/theme.js');
    // disc.html 拆成 disc.dvd.js / disc.cd.js / disc.type.js 三个页面脚本，取首个
    const pageIdx = page === 'disc' ? html.indexOf('js/disc.dvd.js') : html.indexOf(`js/${page}.js`);
    assert.ok(themeIdx !== -1 && pageIdx !== -1 && themeIdx < pageIdx, `${page}.html 须先加载 theme.js 再加载页面脚本`);
  }
  const css = fs.readFileSync(path.join(repo, 'html/css/style.css'), 'utf8');
  assert.match(css, /:root\[data-theme="dark"\]/, '样式须含深色主题变量块');
  assert.match(css, /\.theme-toggle/, '样式须含主题切换按钮');
  const preload = fs.readFileSync(path.join(repo, 'preload/preload.js'), 'utf8');
  for (const name of ['getTheme', 'setTheme', 'onThemeChanged']) {
    assert.match(preload, new RegExp(`${name}:`), `preload 须暴露 ${name}`);
  }
});

test('页面无内联 style 属性（CSP style-src \'self\' 不允许 inline）', () => {
  for (const page of ['index', 'convert', 'merge', 'clip', 'record', 'disc']) {
    const html = fs.readFileSync(path.join(repo, `html/${page}.html`), 'utf8');
    assert.ok(!html.includes('style="'), `${page}.html 不得含内联 style 属性`);
  }
});

test('光盘抓取：IPC 注册、preload 暴露最小 API、首页入口与侧车协议契约', () => {
  const indexSrc = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
  assert.match(indexSrc, /require\('\.\/main\/disc'\)\.registerDiscIpc\(\)/,
    'index.js 须注册光盘抓取 IPC');

  const preload = fs.readFileSync(path.join(repo, 'preload/preload.js'), 'utf8');
  for (const name of ['discPickSource', 'discPickKeydb', 'discListDrives', 'discProbe',
    'discStart', 'discCancel', 'onDiscEvent']) {
    assert.match(preload, new RegExp(`${name}:`), `preload 须暴露 ${name}`);
  }
  // 渲染层不得直接接触侧车子进程或内部取消
  assert.ok(!preload.includes('createDiscSidecar'), 'preload 不得暴露侧车工厂');
  assert.ok(!preload.includes('spawn'), 'preload 不得暴露 spawn');

  const indexHtml = fs.readFileSync(path.join(repo, 'html/index.html'), 'utf8');
  assert.match(indexHtml, /data-feature="disc"/, '首页须有光盘抓取入口');
  const indexJs = fs.readFileSync(path.join(repo, 'html/js/index.js'), 'utf8');
  assert.match(indexJs, /disc\.html/, '首页跳转须指向 disc.html');

  // 侧车协议契约：选轨三态与终态事件不可被静默破坏
  const sidecar = fs.readFileSync(path.join(repo, 'main/disc.js'), 'utf8');
  assert.match(sidecar, /'FFGUI_DISC_SIDECAR_NOT_FOUND'/, '须对侧车缺失给出明确错误');
  assert.match(sidecar, /titleFingerprint/, '抓取须传标题指纹校验');
});

test('主题：主进程持久化设置、拒绝非法值并向所有窗口广播', () => {
  const sent = [];
  const electron = {
    app: { getPath: () => temp },
    BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false,
      webContents: { send: (_ch, theme) => sent.push(theme) } }] },
    ipcMain: { handle() {}, on() {} },
    nativeTheme: {},
  };
  const handlers = {};
  electron.ipcMain.handle = (ch, fn) => { handlers[ch] = fn; };
  electron.ipcMain.on = (ch, fn) => { handlers[ch] = fn; };
  const ctx = { require: (n) => (n === 'electron' ? electron : require(n)),
    process, console: quiet, module: { exports: {} } };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(repo, 'main/theme.js'), 'utf8'), ctx);
  const theme = ctx.module.exports;
  theme.initTheme();
  assert.equal(electron.nativeTheme.themeSource, 'system', '无持久化设置时默认为跟随系统');
  theme.registerThemeIpc();
  handlers['ffgui:theme-set']({}, 'neon');
  assert.equal(electron.nativeTheme.themeSource, 'system', '非法主题值须被拒绝');
  handlers['ffgui:theme-set']({}, 'dark');
  assert.equal(electron.nativeTheme.themeSource, 'dark');
  assert.deepEqual(sent, ['dark'], '切换后须向所有窗口广播');
  const cfg = JSON.parse(fs.readFileSync(path.join(temp, 'config.json'), 'utf8'));
  assert.equal(cfg.theme, 'dark', '主题设置须持久化到 config.json');
  assert.equal(handlers['ffgui:theme-get'](), 'dark');
  theme.initTheme();
  assert.equal(electron.nativeTheme.themeSource, 'dark', '重启后应恢复持久化的主题');
});

// 以下覆盖实际输出文件，而不仅检查参数字符串。
test('老设备预设：10-bit/60fps/6 声道输入转为 Main 3.1/8-bit/最高30fps/AAC双声道', () => {
  const input = path.join(temp, 'legacy-source.mkv');
  execute(['-n', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=60:d=1',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=5.1', '-t', '1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p10le', '-profile:v', 'high10', '-c:a', 'flac', input]);
  for (const preset of ['ipod4-540', 'ipod4-720']) {
    const out = path.join(temp, `${preset}.mp4`);
    execute(api.buildArgs({ devicePreset: preset, vcodec: 'copy', pixFmt: 'yuv420p10le' }, input, out));
    const ss = probe(out).streams;
    const v = ss.find((s) => s.codec_type === 'video'), a = ss.find((s) => s.codec_type === 'audio');
    assert.equal(v.profile, 'Main'); assert.equal(v.level, 31); assert.equal(v.pix_fmt, 'yuv420p');
    assert.ok(v.width <= (preset === 'ipod4-540' ? 960 : 1280));
    assert.ok(v.height <= (preset === 'ipod4-540' ? 540 : 720));
    assert.ok(Math.abs(v.width / v.height - 4 / 3) < 0.01, '不得把 4:3 拉伸成 16:9');
    assert.equal(v.sample_aspect_ratio, '1:1');
    const [n, d] = v.avg_frame_rate.split('/').map(Number); assert.ok(n / d <= 30.001);
    assert.equal(a.codec_name, 'aac'); assert.equal(a.profile, 'LC'); assert.equal(a.channels, 2);
    assert.equal(a.sample_rate, '48000');
    const bytes = fs.readFileSync(out); assert.ok(bytes.indexOf('moov') < bytes.indexOf('mdat'));
  }
});

test('老设备预设保留 23.976 fps；自定义可明确指定 8-bit、Profile 和固定帧率', () => {
  const input = path.join(temp, 'film.mkv');
  execute(['-n', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=24000/1001:d=1',
    '-f', 'lavfi', '-i', 'sine=d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p10le', '-c:a', 'aac', input]);
  for (const [name, job, expected] of [
    ['film-preset', { devicePreset: 'ipod4-540' }, '24000/1001'],
    ['film-custom', { format: 'mp4', vcodec: 'libx264', acodec: 'aac', pixFmt: 'yuv420p',
      h264Profile: 'baseline', h264Level: '3.1', fps: '25', scale: { w: 320, h: 180 } }, '25/1'],
    ['film-custom-15fps', { format: 'mp4', vcodec: 'libx264', acodec: 'aac', pixFmt: 'yuv420p',
      fps: '15', scale: { w: 320, h: 180 } }, '15/1'],
  ]) {
    const out = path.join(temp, `${name}.mp4`); execute(api.buildArgs(job, input, out));
    const v = probe(out).streams.find((s) => s.codec_type === 'video');
    assert.equal(v.pix_fmt, 'yuv420p'); assert.equal(v.avg_frame_rate, expected);
  }
});

test('设备/平台预设：按表锁定 Profile/Level/分辨率/码率，覆盖表单旧值', () => {
  const cases = {
    'bili-1080p': { profile: 'high', level: '4.2', scale: '1920:1080', v: '6000', maxrate: '12000', bufsize: '24000', a: '320', ar: '48000', fpsmax: '60' },
    'bili-720p': { profile: 'high', level: '3.1', scale: '1280:720', v: '3000', maxrate: '6000', bufsize: '12000', a: '192', ar: '48000', fpsmax: '30' },
    'douyin-1080p': { profile: 'high', level: '4.2', scale: '1920:1080', v: '6000', maxrate: '12000', bufsize: '24000', a: '192', ar: '48000', fpsmax: '60' },
    'wechat-1080p': { profile: 'high', level: '4.0', scale: '1920:1080', v: '4000', maxrate: '8000', bufsize: '16000', a: '128', ar: '48000', fpsmax: '30' },
    'youtube-1080p': { profile: 'high', level: '4.2', scale: '1920:1080', v: '8000', maxrate: '12000', bufsize: '24000', a: '384', ar: '48000', fpsmax: '60' },
    'iphone4s': { profile: 'high', level: '4.0', scale: '1920:1080', v: '4000', maxrate: '8000', bufsize: '16000', a: '160', ar: '48000', fpsmax: '30' },
    'psp': { profile: 'main', level: '2.2', scale: '480:272', v: '1000', maxrate: '1500', bufsize: '3000', a: '128', ar: '48000', fpsmax: '30' },
    'android-legacy': { profile: 'baseline', level: '2.1', scale: '800:480', v: '1000', maxrate: '1500', bufsize: '3000', a: '128', ar: '44100', fpsmax: '30' },
    'web-safe': { profile: 'baseline', level: '3.0', scale: '1280:720', v: '2500', maxrate: '5000', bufsize: '10000', a: '128', ar: '44100', fpsmax: '30' },
    'tv-4k': { profile: 'high', level: '5.1', scale: '3840:2160', v: '20000', maxrate: '40000', bufsize: '60000', a: '192', ar: '48000', fpsmax: '30' },
  };
  for (const [preset, e] of Object.entries(cases)) {
    // 表单残留旧值（复制流 / 10-bit）必须被预设表完整覆盖
    const args = api.buildArgs({ devicePreset: preset, vcodec: 'copy', pixFmt: 'yuv420p10le' },
      dual, path.join(temp, `preset-${preset}.mp4`));
    const argStr = args.join(' ');
    assert.ok(argStr.includes(`-c:v libx264`) && argStr.includes(`-pix_fmt yuv420p`), `${preset} 编码器/位深`);
    assert.ok(argStr.includes(`-profile:v ${e.profile}`) && argStr.includes(`-level:v ${e.level}`), `${preset} Profile/Level`);
    assert.ok(argStr.includes(`scale=${e.scale}:`), `${preset} 分辨率`);
    assert.ok(argStr.includes(`-b:v ${e.v}k`) && argStr.includes(`-maxrate ${e.maxrate}k`)
      && argStr.includes(`-bufsize ${e.bufsize}k`), `${preset} 视频码率`);
    assert.ok(argStr.includes(`-b:a ${e.a}k`) && argStr.includes(`-ar ${e.ar}`), `${preset} 音频`);
    assert.ok(argStr.includes(`-fpsmax ${e.fpsmax}`), `${preset} 帧率上限`);
  }
  // 渲染层预设表与主进程预设表键一致，防止下拉选项与落实参数脱节
  const mainSrc = fs.readFileSync(path.join(repo, 'main/ffmpeg.js'), 'utf8');
  const uiSrc = fs.readFileSync(path.join(repo, 'html/js/convert.js'), 'utf8');
  const keys = [...mainSrc.matchAll(/^  '([\w-]+)': \{ format: 'mp4'/gm)].map((m) => m[1]);
  assert.ok(keys.length >= 12, '主进程预设表应含全部预设');
  for (const k of keys) assert.ok(uiSrc.includes(` '${k}':`), `渲染层缺预设 ${k}`);
});

test('PSP 预设真实转码：480×272 / Main 2.2 / AAC 48 kHz', () => {
  const out = path.join(temp, 'psp-real.mp4');
  execute(api.buildArgs({ devicePreset: 'psp' }, dual, out));
  const ss = probe(out).streams;
  const v = ss.find((s) => s.codec_type === 'video');
  assert.equal(v.profile, 'Main');
  assert.equal(v.level, 22, 'Level 2.2 的 level_idc 为 22');
  assert.ok(v.width <= 480 && v.height <= 272);
  const [n, d] = v.avg_frame_rate.split('/').map(Number);
  assert.ok(n / d <= 30.001, 'fpsmax 30 应封顶帧率');
  const a = ss.find((s) => s.codec_type === 'audio');
  assert.equal(a.codec_name, 'aac');
  assert.equal(a.sample_rate, '48000');
});

test('拦截复制流与转换参数的冲突、无效预设和不兼容 Profile/位深', () => {
  for (const opts of [
    { vcodec: 'copy', pixFmt: 'yuv420p' },
    { vcodec: 'copy', scale: { w: 960, h: 540 } },
    { vcodec: 'libx265', h264Profile: 'main' },
    { vcodec: 'libx264', h264Profile: 'main', pixFmt: 'yuv420p10le' },
    { vcodec: 'libx264', h264Level: 'invalid' },
    { vcodec: 'libx264', fps: 'abc' },
    { vcodec: 'libx264', fps: '0' },
    { vcodec: 'libx264', fps: '300' },
    { acodec: 'copy', channels: 2 },
    { acodec: 'aac', sampleRate: 'bad' },
    { devicePreset: 'unknown' },
  ]) assert.throws(() => api.buildArgs({ format: 'mp4', ...opts }, dual, 'unused.mp4'));
});

async function makeTaggedFlac() {
  const image = path.join(temp, 'cover.png'), file = path.join(temp, 'tagged.flac');
  if (fs.existsSync(file)) return { image, file, info: await api.probeFile(file) };
  execute(['-n', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64', '-frames:v', '1', image]);
  execute(['-n', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-i', image,
    '-map', '0:a', '-map', '1:v', '-c:a', 'flac', '-c:v', 'copy', '-disposition:v', 'attached_pic',
    '-metadata', 'title=测试曲名', '-metadata', 'artist=初音ミク', '-metadata', 'album=测试专辑',
    '-metadata', 'album_artist=专辑艺术家', '-metadata', 'composer=作曲者テスト',
    '-metadata', 'track=2/12', '-metadata', 'disc=1/2', '-metadata', 'date=2026',
    '-metadata', 'genre=Electronic', '-metadata', 'comment=中文与日本語',
    '-metadata:s:v', 'comment=Cover (front)', file]);
  return { image, file, info: await api.probeFile(file) };
}
function lowerTags(file) {
  return Object.fromEntries(Object.entries(probe(file).format.tags || {}).map(([k, v]) => [k.toLowerCase(), v]));
}

test('FLAC 转 MP3/M4A/FLAC 保留真实 PNG 封面、作曲者及中日文常用标签', async () => {
  const { image, file, info } = await makeTaggedFlac();
  assert.equal(info.hasVideo, false); assert.equal(info.covers.length, 1);
  for (const format of ['mp3', 'm4a', 'flac']) {
    const out = path.join(temp, `tagged-converted.${format}`);
    execute(api.buildArgs({ format, vcodec: 'none', acodec: 'auto' }, file, out, info));
    const tags = lowerTags(out);
    for (const [key, value] of Object.entries({ title: '测试曲名', artist: '初音ミク', album: '测试专辑',
      album_artist: '专辑艺术家', composer: '作曲者テスト', track: '2/12', disc: '1/2', date: '2026', genre: 'Electronic' })) {
      assert.equal(tags[key], value, `${format}: ${key}`);
    }
    const cover = probe(out).streams.find((s) => s.disposition?.attached_pic);
    assert.ok(cover, `${format} 必须保留封面`); assert.equal(cover.codec_name, 'png');
    const extracted = path.join(temp, `extracted-${format}.png`);
    execute(['-n', '-i', out, '-map', '0:v:0', '-c', 'copy', '-frames:v', '1', extracted]);
    assert.ok(fs.readFileSync(image).equals(fs.readFileSync(extracted)), 'PNG 封面应逐字节保留');
    if (format === 'mp3') assert.equal(fs.readFileSync(out)[3], 3, '默认写入 ID3v2.3');
  }
});

test('MP3 可选 ID3v2.4；关闭封面或标签分别生效；无封面音频正常转换', async () => {
  const { file, info } = await makeTaggedFlac();
  for (const [name, opts] of [
    ['id3v24', { id3Version: '4' }], ['no-cover', { preserveCover: false }],
    ['no-tags', { preserveMetadata: false }],
  ]) {
    const out = path.join(temp, `${name}.mp3`);
    execute(api.buildArgs({ format: 'mp3', vcodec: 'none', acodec: 'auto', ...opts }, file, out, info));
    assert.equal(probe(out).streams.some((s) => s.disposition?.attached_pic), name !== 'no-cover');
    assert.equal(lowerTags(out).composer, name === 'no-tags' ? undefined : '作曲者テスト');
    if (name === 'id3v24') assert.equal(fs.readFileSync(out)[3], 4);
  }
  const out = path.join(temp, 'plain-audio.mp3');
  execute(api.buildArgs({ format: 'mp3', vcodec: 'none' }, audio, out, audioProbe));
  assert.deepEqual(probe(out).streams.map((s) => s.codec_type), ['audio']);
});

test('真实任务使用封面探测结果；WAV 缺少封面实现时给出明确提示', async () => {
  const { file } = await makeTaggedFlac();
  for (const format of ['mp3', 'wav']) {
    const events = [];
    const result = await api.runJob({ isDestroyed: () => false, send: (_, e) => events.push(e) },
      { inputs: [file], outputDir: temp, format, vcodec: 'none' });
    assert.equal(result.done, 1, JSON.stringify(events));
    assert.equal(events.some((e) => e.type === 'file-warning'), format === 'wav');
    const out = events.find((e) => e.type === 'file-done').output;
    assert.equal(probe(out).streams.some((s) => s.disposition?.attached_pic), format === 'mp3');
  }
});

test('设备预设通过任务入口正确生成 MP4；无音轨视频也能输出', async () => {
  for (const input of [dual, silent]) {
    const events = [];
    const result = await api.runJob({ isDestroyed: () => false, send: (_, e) => events.push(e) },
      { inputs: [input], outputDir: temp, format: 'wav', devicePreset: 'ipod4-540' });
    assert.equal(result.done, 1, JSON.stringify(events));
    const out = events.find((e) => e.type === 'file-done').output;
    assert.equal(path.extname(out), '.mp4');
    assert.equal(audios(out).length, input === dual ? 1 : 0);
  }
});

test('30 秒试转确实限制输出时长，不覆盖或截短原文件', async () => {
  const input = path.join(temp, 'long.wav'), out = path.join(temp, 'sample.mp3');
  execute(['-n', '-f', 'lavfi', '-i', 'sine=duration=35', input]);
  const original = fs.readFileSync(input);
  execute(api.buildArgs({ format: 'mp3', vcodec: 'none', sampleOnly: true }, input, out));
  const duration = Number(probe(out).format.duration);
  assert.ok(duration >= 30 && duration < 30.2, `试转时长：${duration}`);
  assert.ok(original.equals(fs.readFileSync(input)));
});

test('多个封面保留类型，JPEG 原样复制，WebP 封面转换为兼容图片', async () => {
  const { image, file } = await makeTaggedFlac();
  const jpeg = path.join(temp, 'back.jpg'), webp = path.join(temp, 'webp.webp');
  execute(['-n', '-i', image, '-frames:v', '1', jpeg]);
  execute(['-n', '-i', image, '-frames:v', '1', webp]);
  const input = path.join(temp, 'multi-cover.mp3');
  execute(['-n', '-i', file, '-i', jpeg, '-i', webp, '-map', '0:a', '-map', '0:v', '-map', '1:v', '-map', '2:v',
    '-c:a', 'libmp3lame', '-c:v', 'copy', '-disposition:v', 'attached_pic',
    '-metadata:s:v:1', 'comment=Cover (back)', '-metadata:s:v:2', 'comment=Other', input]);
  const info = await api.probeFile(input), out = path.join(temp, 'multi-cover-output.mp3');
  assert.equal(info.covers.length, 3);
  execute(api.buildArgs({ format: 'mp3', vcodec: 'none' }, input, out, info));
  const covers = probe(out).streams.filter((s) => s.disposition?.attached_pic);
  assert.deepEqual(covers.map((s) => s.codec_name), ['png', 'mjpeg', 'mjpeg']);
  assert.equal(covers[1].tags.comment, 'Cover (back)');
});

// 以下覆盖实际输出文件，而不仅检查参数字符串。
test('可视化裁剪：归一化矩形校验，非法值一律拒绝、合法边界可接受', async () => {
  const base = { format: 'mp4', vcodec: 'libx264', acodec: 'aac' };
  const reject = (crop) => assert.throws(() => api.buildArgs({ ...base, crop }, dual, 'unused.mp4'),
    /裁剪区域/, `应拒绝 ${JSON.stringify(crop)}`);
  // 缺字段：w/h 缺失、只有宽高没有起点
  for (const crop of [
    { x: 0, y: 0, w: 0.5 },
    { x: 0, y: 0, h: 0.5 },
    { x: 0.25, y: 0.25, w: 0.5 },
    { x: 0.25, y: 0.25, h: 0.5 },
    { w: 0.5, h: 0.5 },
    {},
  ]) reject(crop);
  // 字符串、NaN、Infinity、null 字段、数组、标量
  for (const crop of [
    { x: '0.25', y: 0.25, w: 0.5, h: 0.5 },
    { x: 0.25, y: '0.25', w: 0.5, h: 0.5 },
    { x: 0.25, y: 0.25, w: '0.5', h: 0.5 },
    { x: 0.25, y: 0.25, w: 0.5, h: '0.5' },
    { x: NaN, y: 0.25, w: 0.5, h: 0.5 },
    { x: 0.25, y: Infinity, w: 0.5, h: 0.5 },
    { x: 0.25, y: -Infinity, w: 0.5, h: 0.5 },
    { x: 0.25, y: 0.25, w: NaN, h: 0.5 },
    { x: 0.25, y: 0.25, w: Infinity, h: 0.5 },
    { x: 0.25, y: 0.25, w: 0.5, h: null },
    { x: 0.25, y: 0.25, w: 0.5, h: undefined },
    [0.25, 0.25, 0.5, 0.5],
    'x=0.25',
    0.25,
    true,
  ]) reject(crop);
  // 负数起点
  for (const crop of [
    { x: -0.1, y: 0.25, w: 0.5, h: 0.5 },
    { x: 0.25, y: -0.1, w: 0.5, h: 0.5 },
    { x: -1e-9, y: 0, w: 0.5, h: 0.5 },
    { x: 0, y: -1e-9, w: 0.5, h: 0.5 },
  ]) reject(crop);
  // 零/负宽高
  for (const crop of [
    { x: 0.25, y: 0.25, w: 0, h: 0.5 },
    { x: 0.25, y: 0.25, w: 0.5, h: 0 },
    { x: 0.25, y: 0.25, w: -0.2, h: 0.5 },
    { x: 0.25, y: 0.25, w: 0.5, h: -0.2 },
  ]) reject(crop);
  // 超出 1
  for (const crop of [
    { x: 0.75, y: 0.25, w: 0.5, h: 0.5 },
    { x: 0.25, y: 0.75, w: 0.5, h: 0.5 },
    { x: 0.5, y: 0.5, w: 0.6, h: 0.4 },
    { x: 1.5, y: 0, w: 0.5, h: 0.5 },
    { x: 0, y: 0, w: 1.5, h: 1 },
    { x: 0, y: 0, w: 1, h: 1.0001 },
  ]) reject(crop);
  // 合法边界可接受：整幅画面、常见比例、浮点求和误差在容差内、极小区域
  for (const crop of [
    { x: 0, y: 0, w: 1, h: 1 },
    { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
    { x: 0.1, y: 0.2, w: 0.3, h: 0.8 },
    { x: 0.999999, y: 0, w: 1e-6, h: 1 },
    { x: 0.1 + 0.2, y: 0, w: 0.7 - (0.1 + 0.2), h: 0.5 },
    { x: 0, y: 0, w: 0.3, h: 1 },
  ]) {
    const args = api.buildArgs({ ...base, crop }, dual, 'unused.mp4');
    assert.match(args[args.indexOf('-vf') + 1], /^crop=/, `合法 crop 应进入滤镜链：${JSON.stringify(crop)}`);
  }
  // 无 crop 时不产生滤镜链，也不报错
  for (const crop of [null, undefined]) {
    const args = api.buildArgs({ ...base, crop }, dual, 'unused.mp4');
    assert.equal(args.indexOf('-vf'), -1);
  }
  // 表达式只含数字与 crop/trunc/max/min/in_w 等标识符，绝不夹带未校验字符串；
  // 滤镜选项值内的逗号必须转义为 "\,"，否则会被当成滤镜分隔符
  const vf = api.buildArgs({ ...base, crop: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } }, dual, 'unused.mp4')
    .slice(api.buildArgs({ ...base, crop: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } }, dual, 'unused.mp4').indexOf('-vf') + 1)[0];
  assert.equal(vf, 'crop=w=max(2\\,trunc(in_w*0.3/2)*2):h=max(2\\,trunc(in_h*0.4/2)*2)'
    + ':x=max(0\\,min(trunc(in_w*0.1)\\,in_w-out_w)):y=max(0\\,min(trunc(in_h*0.2)\\,in_h-out_h))');
  // 极小选框也必须是合法表达式：w/h 用 max(2,...) 兜底，不会取偶成 0
  const tinyVf = api.buildArgs({ ...base, crop: { x: 0.999999, y: 0, w: 1e-6, h: 1 } }, dual, 'unused.mp4')
    .slice(api.buildArgs({ ...base, crop: { x: 0.999999, y: 0, w: 1e-6, h: 1 } }, dual, 'unused.mp4').indexOf('-vf') + 1)[0];
  assert.match(tinyVf, /w=max\(2\\,trunc\(in_w\*0\.000001\/2\)\*2\)/, `极小宽兜底：${tinyVf}`);
  assert.match(tinyVf, /x=max\(0\\,min\(trunc\(in_w\*0\.999999\)\\,in_w-out_w\)\)/, `x 钳制：${tinyVf}`);
});

test('裁剪实际执行：按比例换算成像素，区域与尺寸都正确', async () => {
  // 160x120 输入，右上四分之一叠一块纯红，便于验证 x/y 偏移确实生效
  const input = path.join(temp, 'crop-source.mkv');
  const red = path.join(temp, 'crop-red.png');
  execute(['-n', '-f', 'lavfi', '-i', 'color=c=red:s=80x60:r=10:d=0.5', '-frames:v', '1', red]);
  execute(['-n', '-i', dual, '-i', red, '-filter_complex', '[0:v][1:v]overlay=x=80:y=0[v]',
    '-map', '[v]', '-c:v', 'libx264', '-g', '1', '-pix_fmt', 'yuv420p', input]);
  assert.deepEqual(dims(input), [160, 120]);
  const isRed = (px) => px[0] > 200 && px[1] < 30 && px[2] < 30;
  const originRed = pixelAt(input, 100, 10);
  assert.ok(isRed(originRed), `原片右上角应为红色，实际 ${JSON.stringify(originRed)}`);
  const originBlack = pixelAt(input, 10, 10);
  assert.ok(!isRed(originBlack), '原片左上角应保持原画面');
  const base = { format: 'mkv', vcodec: 'libx264', acodec: 'aac' };
  // 取右上 50%/50%：160x120 -> 80x60，且左上角像素落在红色叠加区
  const out = path.join(temp, 'crop-half.mkv');
  execute(api.buildArgs({ ...base, crop: { x: 0.5, y: 0, w: 0.5, h: 0.5 } }, input, out));
  assert.deepEqual(dims(out), [80, 60], 'crop 50%/50% 应为 80x60');
  assert.ok(isRed(pixelAt(out, 20, 20)), '右上角裁剪结果应落在红色叠加区');
  // 取左下 50%/50%：尺寸同为 80x60，但左上角像素应回到原画面（非红色叠加区）
  const out2 = path.join(temp, 'crop-quarter.mkv');
  execute(api.buildArgs({ ...base, crop: { x: 0, y: 0.5, w: 0.5, h: 0.5 } }, input, out2));
  assert.deepEqual(dims(out2), [80, 60]);
  assert.ok(!isRed(pixelAt(out2, 20, 20)), '左下角裁剪结果不应落在红色叠加区');
  // 非整数比例：33%/67% -> trunc(160*0.33/2)*2=52, trunc(120*0.67/2)*2=80
  const out3 = path.join(temp, 'crop-odd.mkv');
  execute(api.buildArgs({ ...base, crop: { x: 0.5, y: 0, w: 0.33, h: 0.67 } }, input, out3));
  assert.deepEqual(dims(out3), [52, 80], '宽高应按比例换算后向下取偶数');
  // 任务入口同样生效（runJob 经 normalizeConvertJob 后 crop 仍被保留）
  const events = [];
  const result = await api.runJob({ isDestroyed: () => false, send: (_, e) => events.push(e) },
    { inputs: [input], outputDir: temp, format: 'mkv', vcodec: 'libx264', acodec: 'aac',
      crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 } });
  assert.equal(result.done, 1, JSON.stringify(events));
  assert.deepEqual(dims(events.find((e) => e.type === 'file-done').output), [80, 60]);
  // 设备预设下 crop 同样保留（normalizeConvertJob spread 不能丢掉 crop）
  const presetEvents = [];
  const presetResult = await api.runJob({ isDestroyed: () => false, send: (_, e) => presetEvents.push(e) },
    { inputs: [input], outputDir: temp, format: 'mp4', devicePreset: 'ipod4-540',
      crop: { x: 0.5, y: 0, w: 0.5, h: 1 } });
  assert.equal(presetResult.done, 1, JSON.stringify(presetEvents));
  const presetOut = presetEvents.find((e) => e.type === 'file-done').output;
  // 裁到右半边整幅高度得到 80x120（2:3），等比放进 960x540 后为 360x540；
  // 若 crop 被 normalizeConvertJob 丢掉，4:3 的 160x120 会得到 720x540
  assert.deepEqual(dims(presetOut), [360, 540], 'crop 必须在设备预设下依然生效');
});

test('裁剪与缩放同用：crop 必须位于 scale 之前，输出尺寸以缩放为准', () => {
  const input = path.join(temp, 'crop-scale.mkv');
  execute(['-n', '-i', dual, '-vf', 'pad=320:240:0:0', '-c:v', 'libx264', '-g', '1', input]);
  assert.deepEqual(dims(input), [320, 240]);
  const base = { format: 'mkv', vcodec: 'libx264', acodec: 'aac', crop: { x: 0, y: 0, w: 0.25, h: 0.25 } };
  // 指定尺寸：裁剪到 80x60 后强制缩放到 200x200
  const out = path.join(temp, 'crop-scale-out.mkv');
  const args = api.buildArgs({ ...base, scale: { w: 200, h: 200 } }, input, out);
  const vf = args[args.indexOf('-vf') + 1];
  assert.ok(vf.indexOf('crop=') < vf.indexOf('scale='), `crop 必须位于 scale 之前：${vf}`);
  execute(args);
  assert.deepEqual(dims(out), [200, 200]);
  // 百分比缩放：先裁到 80x60 再缩 50% 得到 40x30。
  // 若 crop 被放到 scale 之后，比例会按 320x240 计算成 160x120 再缩半得 80x60，
  // 因此该断言能真正区分两种顺序
  const out2 = path.join(temp, 'crop-scale-percent.mkv');
  const args2 = api.buildArgs({ ...base, scale: { percent: 50 } }, input, out2);
  const vf2 = args2[args2.indexOf('-vf') + 1];
  assert.ok(vf2.indexOf('crop=') < vf2.indexOf('scale='), `crop 必须位于 scale 之前：${vf2}`);
  execute(args2);
  assert.deepEqual(dims(out2), [40, 30], '先裁剪到 80x60 再缩 50% 应为 40x30');
});

test('极小合法选框：宽高兜底为 2 且边缘不越界，普通选框结果不变', async () => {
  // 100x100 输入 + 1% 选框：trunc(100*0.01/2)*2 会取偶成 0，旧实现直接报
  // "Invalid too big or non positive size"，这里必须实际执行成功并得到 2 像素
  const input = path.join(temp, 'crop-tiny-src.mkv');
  execute(['-n', '-f', 'lavfi', '-i', 'color=c=red:s=100x100:r=10:d=0.5', '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p', input]);
  assert.deepEqual(dims(input), [100, 100]);
  const base = { format: 'mkv', vcodec: 'libx264', acodec: 'aac' };
  // 先证明旧表达式确实会失败（否则兜底就没有意义）
  const broken = execute(['-n', '-i', input, '-vf',
    'crop=w=trunc(in_w*0.01/2)*2:h=trunc(in_h*0.01/2)*2:x=0:y=0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(temp, 'crop-tiny-broken.mkv')], false);
  assert.notEqual(broken.status, 0, '取偶成 0 的表达式必须失败');
  assert.match(broken.stderr, /non positive size/);
  // 1% 极小框：宽高兜底为 2，位置在原点
  const out = path.join(temp, 'crop-tiny-1pct.mkv');
  execute(api.buildArgs({ ...base, crop: { x: 0, y: 0, w: 0.01, h: 0.01 } }, input, out));
  assert.deepEqual(dims(out), [2, 2], '极小选框宽高必须兜底为 2');
  nearPixel(out, 0, 0, [255, 0, 0]);
  // 右下边缘极小框：x=0.999999 -> trunc(100*0.999999)=99，w 兜底为 2，
  // x 被钳制到 in_w-out_w = 98，最终 2x2 且不越界
  const out2 = path.join(temp, 'crop-tiny-edge.mkv');
  execute(api.buildArgs({ ...base, crop: { x: 0.999999, y: 0.999999, w: 1e-6, h: 1e-6 } }, input, out2));
  assert.deepEqual(dims(out2), [2, 2], '右下边缘极小框必须兜底为 2');
  nearPixel(out2, 1, 1, [255, 0, 0]);
  // 160x120 上右/下边缘极小框：w/h 兜底为 2，高度保持 120
  for (const [name, crop, expected] of [
    ['crop-tiny-right', { x: 0.999999, y: 0, w: 1e-6, h: 1 }, [2, 120]],
    ['crop-tiny-bottom', { x: 0, y: 0.999999, w: 1, h: 1e-6 }, [160, 2]],
    ['crop-tiny-both', { x: 0.999999, y: 0.999999, w: 1e-6, h: 1e-6 }, [2, 2]],
  ]) {
    const o = path.join(temp, `${name}.mkv`);
    execute(api.buildArgs({ ...base, crop }, dual, o));
    assert.deepEqual(dims(o), expected, `${name} 应为 ${expected.join('x')}`);
    assert.ok(pixelAt(o, expected[0] - 1, expected[1] - 1).length === 3, '右下角像素必须存在');
  }
  // 普通选框结果不变：50% -> 80x60、33%/67% -> 52x80
  for (const [crop, expected] of [
    [{ x: 0.25, y: 0.25, w: 0.5, h: 0.5 }, [80, 60]],
    [{ x: 0.5, y: 0, w: 0.33, h: 0.67 }, [52, 80]],
    [{ x: 0, y: 0, w: 1, h: 1 }, [160, 120]],
  ]) {
    const o = path.join(temp, `crop-tiny-normal-${expected.join('x')}.mkv`);
    execute(api.buildArgs({ ...base, crop }, dual, o));
    assert.deepEqual(dims(o), expected, `普通选框 ${JSON.stringify(crop)} 应仍为 ${expected.join('x')}`);
  }
});

test('裁剪与直接复制视频流同存必须报错，无 crop 时复制不受影响', () => {
  for (const crop of [
    { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
    { x: 0, y: 0, w: 1, h: 1 },
  ]) {
    assert.throws(() => api.buildArgs({ format: 'mkv', vcodec: 'copy', acodec: 'copy', crop }, dual, 'unused.mp4'),
      /直接复制视频不能裁剪/);
  }
  const out = path.join(temp, 'copy-no-crop.mkv');
  execute(api.buildArgs({ format: 'mkv', vcodec: 'copy', acodec: 'copy' }, dual, out));
  assert.deepEqual(dims(out), [160, 120]);
  // 纯音频输出下 crop 被忽略，不报错也不影响音频转换
  const audioOut = path.join(temp, 'crop-audio-only.m4a');
  execute(api.buildArgs({ format: 'm4a', vcodec: 'none', acodec: 'aac',
    crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 } }, dual, audioOut));
  assert.equal(audios(audioOut).length, 2);
  // 无视频流（vcodec none）时同样忽略 crop
  const noneOut = path.join(temp, 'crop-no-video.mp4');
  execute(api.buildArgs({ format: 'mp4', vcodec: 'none', acodec: 'aac',
    crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 } }, dual, noneOut));
  assert.deepEqual(probe(noneOut).streams.map((s) => s.codec_type), ['audio', 'audio']);
  // 非法 crop 即使在纯音频分支也应拒绝（校验不依赖输出类型）
  assert.throws(() => api.buildArgs({ format: 'm4a', vcodec: 'none', acodec: 'aac',
    crop: { x: 0, y: 0, w: 0.5 } }, dual, 'unused.mp4'), /裁剪区域/);
});

// ---------- 录屏写盘 / 收尾 / 重封装 ----------

// 假写流：可控制 open 时机与写/结束报错，覆盖真实 fs 难注入的失败路径
function fakeRecordStream({ open = 'async', writeError = null, endError = null, order = 'error-first' } = {}) {
  const stream = new EventEmitter();
  stream.destroyed = false;
  stream.closed = false;
  stream.writableEnded = false;
  stream.write = (buf, cb) => {
    setImmediate(() => { if (cb) cb(writeError); });
    return true;
  };
  stream.end = (cb) => {
    stream.writableEnded = true;
    setImmediate(() => {
      if (endError && order === 'error-first') stream.emit('error', endError);
      if (cb) cb();
      if (endError && order === 'error-last') stream.emit('error', endError);
    });
  };
  stream.destroy = () => {
    stream.destroyed = true;
    setImmediate(() => {
      stream.closed = true;
      stream.emit('close');
    });
  };
  if (open === 'async') setImmediate(() => stream.emit('open'));
  return stream;
}

// 假 ffmpeg：把重封装“产物”写到命令最后一个参数（临时文件）后立即成功
function fakeRemuxExecFile(content = 'REMUXED') {
  return (file, args, options, cb) => {
    fs.writeFileSync(args[args.length - 1], content);
    cb(null);
  };
}

test('录屏：写流 open 成功后才返回 true，open 前已登记（isRecording 为真）', async () => {
  const target = path.join(temp, 'record-open.webm');
  const fake = fakeRecordStream({ open: 'manual' });
  const mock = load({ fs: { ...fs, createWriteStream: () => fake } });
  const pending = mock.startRecord(target);
  let started = false;
  pending.then(() => { started = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(started, false, 'open 前不能报告已开始');
  assert.equal(mock.isRecording(), true, 'open 阶段也算录制中，关闭窗口时要拦住');
  fake.emit('open');
  assert.equal(await pending, true);
  assert.equal(started, true);
  assert.equal(await mock.discardRecord(target), true);
});

test('录屏：目标目录无效时 recordStart 拒绝并清空登记，迟到分块不会新建流', async () => {
  const mock = load();
  const target = path.join(temp, 'record-no-such-dir', 'x.webm');
  await assert.rejects(() => mock.startRecord(target), (err) => err.code === 'ENOENT');
  assert.equal(mock.isRecording(), false);
  await assert.rejects(() => mock.writeRecordChunk(target, Buffer.from('late')), /录制输出流不存在/);
});

test('录屏：open 尚未完成就丢弃，不留空文件且迟到的开始不会成功', async () => {
  const mock = load();
  const target = path.join(temp, 'record-pending-discard.webm');
  const pending = mock.startRecord(target);
  const discarded = mock.discardRecord(target);
  assert.equal(typeof discarded.then, 'function', 'recordDiscard 必须返回可等待的 Promise');
  await assert.rejects(() => pending, /录制输出流不存在/);
  assert.equal(await discarded, true);
  assert.equal(fs.existsSync(target), false, '丢弃后不能残留 open 时创建的空文件');
  assert.equal(mock.isRecording(), false);
});

test('录屏：写盘报错后迟到分块、discard 与 finish 都安全', async () => {
  const target = path.join(temp, 'record-write-error.webm');
  const writeError = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  const fake = fakeRecordStream({ writeError });
  const mock = load({ fs: { ...fs, createWriteStream: () => fake } });
  assert.equal(await mock.startRecord(target), true);
  await assert.rejects(() => mock.writeRecordChunk(target, Buffer.from('a')), /ENOSPC/);
  // fd 关闭前保持登记：紧接着的 recordDiscard 才能等 'close' 再删文件（Windows EBUSY）
  assert.equal(mock.isRecording(), true);
  // 期间迟到的分块仍按原错误拒绝，不会重新建流截断文件
  await assert.rejects(() => mock.writeRecordChunk(target, Buffer.from('b')), /ENOSPC/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(mock.isRecording(), false);
  await assert.rejects(() => mock.writeRecordChunk(target, Buffer.from('c')), /录制输出流不存在/);
  assert.equal(await mock.discardRecord(target), true);
  const res = await mock.finishRecord(target);
  assert.equal(res.ok, false);
});

test('录屏收尾：error + end 先后到达也只收尾一次，不重封装损坏文件', async () => {
  const target = path.join(temp, 'record-finish-race.webm');
  fs.writeFileSync(target, 'ORIGINAL');
  let remuxCalls = 0;
  const fake = fakeRecordStream({ endError: new Error('EIO: i/o error') });
  const mock = load({
    fs: { ...fs, createWriteStream: () => fake },
    execFile: (file, args, options, cb) => {
      remuxCalls++;
      fs.writeFileSync(args[args.length - 1], 'REMUXED');
      cb(null);
    },
  });
  assert.equal(await mock.startRecord(target), true);
  const res = await mock.finishRecord(target);
  assert.equal(res.ok, false);
  assert.equal(remuxCalls, 0, '写流报错时不能进入重封装');
  assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL');
});

test('录屏收尾：end 先成功、error 迟到时只重封装一次', async () => {
  const target = path.join(temp, 'record-finish-late-error.webm');
  fs.writeFileSync(target, 'ORIGINAL');
  let remuxCalls = 0;
  const fake = fakeRecordStream({ endError: new Error('EIO: i/o error'), order: 'error-last' });
  const mock = load({
    fs: { ...fs, createWriteStream: () => fake },
    execFile: (file, args, options, cb) => {
      remuxCalls++;
      fs.writeFileSync(args[args.length - 1], 'REMUXED');
      cb(null);
    },
  });
  assert.equal(await mock.startRecord(target), true);
  const res = await mock.finishRecord(target);
  assert.equal(res.ok, true);
  assert.equal(remuxCalls, 1, 'error 与 end 都到达时只能重封装一次');
  assert.equal(fs.readFileSync(target, 'utf8'), 'REMUXED');
  assert.equal(fs.existsSync(target.replace(/(\.webm)?$/i, '.ffgui-remux.webm')), false);
});

test('录屏重封装：产物完整时替换原文件并清理临时文件', async () => {
  const target = path.join(temp, 'record-remux.webm');
  fs.writeFileSync(target, 'ORIGINAL');
  const mock = load({ execFile: fakeRemuxExecFile() });
  assert.equal(await mock.remuxRecordInPlace(target), true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'REMUXED');
  assert.equal(fs.existsSync(target.replace(/(\.webm)?$/i, '.ffgui-remux.webm')), false);
});

test('录屏重封装：直接替换失败时退回备份流程并能成功换入', async () => {
  const target = path.join(temp, 'record-remux-fallback.webm');
  fs.writeFileSync(target, 'ORIGINAL');
  const tmpPath = target.replace(/(\.webm)?$/i, '.ffgui-remux.webm');
  let attempts = 0;
  const mock = load({
    fs: {
      ...fs,
      renameSync: (from, to) => {
        // 第一次“临时产物 → 原文件”模拟被占用失败，逼出备份/恢复分支
        if (to === target && from === tmpPath && attempts++ === 0) {
          throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        }
        return fs.renameSync(from, to);
      },
    },
    execFile: fakeRemuxExecFile(),
  });
  assert.equal(await mock.remuxRecordInPlace(target), true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'REMUXED');
  assert.equal(fs.existsSync(`${target}.ffgui-backup`), false);
  assert.equal(fs.existsSync(tmpPath), false);
});

test('录屏重封装：替换失败时原文件仍在原位置，残留临时/备份都被清理', async () => {
  const target = path.join(temp, 'record-remux-fail.webm');
  fs.writeFileSync(target, 'ORIGINAL');
  const tmpPath = target.replace(/(\.webm)?$/i, '.ffgui-remux.webm');
  const mock = load({
    fs: {
      ...fs,
      renameSync: (from, to) => {
        // 模拟杀软/播放器占住目标文件：任何“换入原位置”都失败，备份仍可移动
        if (to === target && from === tmpPath) {
          throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        }
        return fs.renameSync(from, to);
      },
    },
    execFile: fakeRemuxExecFile(),
  });
  assert.equal(await mock.remuxRecordInPlace(target), false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL');
  assert.equal(fs.existsSync(tmpPath), false);
  assert.equal(fs.existsSync(`${target}.ffgui-backup`), false);
});

test('录屏重封装：存在残留备份时放弃替换，原文件与备份都不动', async () => {
  const target = path.join(temp, 'record-remux-stale-backup.webm');
  fs.writeFileSync(target, 'ORIGINAL');
  fs.writeFileSync(`${target}.ffgui-backup`, 'OLD-ORIGINAL');
  const mock = load({ execFile: fakeRemuxExecFile() });
  assert.equal(await mock.remuxRecordInPlace(target), false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL');
  assert.equal(fs.readFileSync(`${target}.ffgui-backup`, 'utf8'), 'OLD-ORIGINAL');
  assert.equal(fs.existsSync(target.replace(/(\.webm)?$/i, '.ffgui-remux.webm')), false);
});

test('退出：窗口关闭与应用退出都走 taskgate.shutdown，不再固定 sleep 后强退', () => {
  const src = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
  assert.match(src, /taskgate\.shutdown\(\)/, 'close / before-quit 必须调用统一的 shutdown');
  assert.ok(!/setTimeout\([\s\S]{0,80}win\.destroy/.test(src), '不能再固定延时后销毁窗口');
  assert.match(src, /app\.on\('before-quit'/, '必须处理应用层退出');
  assert.match(src, /quitting/, 'before-quit 必须有防重入标志');
});

test('录屏丢弃：close 未落地前 isRecording 仍为 true，Promise 等 close 后才 resolve', async () => {
  const target = path.join(temp, 'record-discard-close-wait.webm');
  fs.writeFileSync(target, 'PARTIAL');
  let unlinkCalls = 0;
  const fake = fakeRecordStream();
  let fireClose = null;
  fake.destroy = () => {
    fake.destroyed = true;
    fireClose = () => {
      fake.closed = true;
      fake.emit('close');
    };
  };
  const mock = load({
    fs: {
      ...fs,
      createWriteStream: () => fake,
      unlinkSync: (file) => {
        if (file === target) unlinkCalls++;
        return fs.unlinkSync(file);
      },
    },
  });
  assert.equal(await mock.startRecord(target), true);
  let settled = false;
  const discarded = mock.discardRecord(target);
  discarded.then(() => { settled = true; });
  assert.equal(mock.isRecording(), true, 'close 落地前不能提前变空闲');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false, 'close 前 discard 的 Promise 不能 resolve');
  assert.equal(fs.existsSync(target), true);
  assert.ok(fireClose, 'discard 应已 destroy 写流并等待 close');
  fireClose();
  assert.equal(await discarded, true);
  assert.equal(mock.isRecording(), false);
  assert.equal(fs.existsSync(target), false);
  assert.equal(unlinkCalls, 1);
  // close 之后迟到的 error 不能再触发一次清理（无未捕获异常）
  fake.emit('error', new Error('late error'));
  assert.equal(unlinkCalls, 1);
});

test('录屏收尾：end/remux 期间保持 isRecording，重复 finish 共享结果，discard 不删正在保存的文件', async () => {
  const target = path.join(temp, 'record-finish-lifecycle.webm');
  fs.writeFileSync(target, 'ORIGINAL');
  const fake = fakeRecordStream();
  let endCb = null;
  fake.end = (cb) => {
    fake.writableEnded = true;
    endCb = cb;
  };
  let releaseRemux = null;
  const mock = load({
    fs: { ...fs, createWriteStream: () => fake },
    execFile: (file, args, options, cb) => {
      releaseRemux = () => {
        fs.writeFileSync(args[args.length - 1], 'REMUXED');
        cb(null);
      };
    },
  });
  assert.equal(await mock.startRecord(target), true);

  const first = mock.finishRecord(target);
  const second = mock.finishRecord(target);
  assert.equal(first, second, '重复 recordFinish 必须共享同一 Promise');
  assert.equal(mock.isRecording(), true, 'end 未完成时仍算录制中');
  await assert.rejects(() => mock.writeRecordChunk(target, Buffer.from('late')), /录制输出流不存在/);

  endCb();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(mock.isRecording(), true, '重封装期间仍算录制中');
  assert.ok(releaseRemux, 'end 回调后应进入重封装');
  assert.equal(mock.discardRecord(target), first, 'finish 期间 discard 只能等保存完成');
  assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL');

  const discardAll = mock.discardOpenRecords();
  let discardSettled = false;
  discardAll.then(() => { discardSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(discardSettled, false, '保存未完成前 discardOpenRecords 不能返回');
  assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL', '不能删正在保存的文件');
  assert.equal(mock.isRecording(), true);

  releaseRemux();
  const result = await first;
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'REMUXED');
  await discardAll;
  assert.equal(mock.isRecording(), false, '保存完成后释放登记');
  assert.equal(fs.existsSync(target), true, '退出清理不能删已保存的文件');
});

// ---------- 第 6 项：preload URL、抓帧可靠性、打包裁剪、单实例 ----------

// 在 vm 中加载 preload，只桩掉 electron；pathToFileUrl 走内部同步 IPC，
// 这里用主进程同一实现（api.fileUrlForPath）模拟返回值
function loadPreload(sendSync = () => undefined) {
  const exposed = {};
  const ctx = {
    require: (name) => name === 'electron'
      ? {
        contextBridge: { exposeInMainWorld: (key, api) => { exposed[key] = api; } },
        ipcRenderer: { sendSync },
        webUtils: {},
      }
      : require(name),
    process,
    console: quiet,
    Buffer,
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(repo, 'preload/preload.js'), 'utf8'), ctx);
  return exposed.ffgui;
}

test('preload：pathToFileUrl 经同步 IPC 用 Node pathToFileURL 编码空格、中文与 #/?/%', () => {
  const calls = [];
  const preload = loadPreload((channel, p) => {
    if (channel !== 'ffgui:path-to-file-url') return undefined;
    calls.push([channel, p]);
    return api.fileUrlForPath(p);
  });
  assert.equal(typeof preload.pathToFileUrl, 'function');
  if (process.platform === 'win32') {
    // Windows：盘符归一为 /C:/，反斜杠转正斜杠，保留字符百分号编码
    const drive = String.raw`C:\Users\陈 三\a#b?c%d.png`;
    const expectedDrive = 'file:///C:/Users/%E9%99%88%20%E4%B8%89/a%23b%3Fc%25d.png';
    assert.equal(api.fileUrlForPath(drive), expectedDrive);
    assert.equal(preload.pathToFileUrl(drive), expectedDrive);
    assert.deepEqual(calls[0], ['ffgui:path-to-file-url', drive]);

    const spaces = String.raw`C:\Program Files\video #1.mp4`;
    const expectedSpaces = 'file:///C:/Program%20Files/video%20%231.mp4';
    assert.equal(api.fileUrlForPath(spaces), expectedSpaces);
    assert.equal(preload.pathToFileUrl(spaces), expectedSpaces);
  } else {
    // POSIX：绝对路径直接映射，空格、中文与保留字符同样编码
    const posix = '/Users/陈 三/a#b?c%d.png';
    const expectedPosix = 'file:///Users/%E9%99%88%20%E4%B8%89/a%23b%3Fc%25d.png';
    assert.equal(api.fileUrlForPath(posix), expectedPosix);
    assert.equal(preload.pathToFileUrl(posix), expectedPosix);
    assert.deepEqual(calls[0], ['ffgui:path-to-file-url', posix]);

    const spaces = '/tmp/video #1.mp4';
    const expectedSpaces = 'file:///tmp/video%20%231.mp4';
    assert.equal(api.fileUrlForPath(spaces), expectedSpaces);
    assert.equal(preload.pathToFileUrl(spaces), expectedSpaces);
  }
  // preload 不再自己拼接 file:///（#、? 会被当成 URL 语法）
  const preloadSrc = fs.readFileSync(path.join(repo, 'preload/preload.js'), 'utf8');
  assert.ok(!/['"]file:\/\/\/['"]\s*\+/.test(preloadSrc));
  assert.match(preloadSrc, /sendSync\('ffgui:path-to-file-url'/, '必须委托主进程计算，沙箱 url 模块没有 pathToFileURL');
});

test('抓帧：失败保留旧 PNG 不报成功，成功后原子换入且不留临时文件', async () => {
  const out = path.join(temp, 'capture-frame.png');
  fs.writeFileSync(out, 'OLD-PNG');
  const frameApi = load();
  const tmpLeftovers = () => fs.readdirSync(temp).filter((f) => f.startsWith(`.${path.basename(out)}.ffgui-`));

  let task = frameApi.beginFfmpegTask('抓帧测试');
  const failed = await frameApi.captureFrameToFile(task, path.join(temp, 'missing.mp4'), 0, out);
  frameApi.endFfmpegTask(task);
  assert.equal(failed.ok, false);
  assert.equal(failed.cancelled, false);
  assert.equal(fs.readFileSync(out, 'utf8'), 'OLD-PNG', '抓帧失败不能动用户已选定的旧文件');
  assert.deepEqual(tmpLeftovers(), [], '失败后临时截图必须清理');

  task = frameApi.beginFfmpegTask('抓帧测试');
  const ok = await frameApi.captureFrameToFile(task, dual, 0.4, out);
  frameApi.endFfmpegTask(task);
  assert.equal(ok.ok, true);
  assert.equal(ok.output, out);
  const png = fs.readFileSync(out);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], '成功产物必须是 PNG');
  assert.deepEqual(tmpLeftovers(), [], '成功后临时文件已换入目标');
});

test('抓帧：取消会杀掉实际子进程，半成品不覆盖旧图', async () => {
  const out = path.join(temp, 'capture-frame-cancel.png');
  fs.writeFileSync(out, 'OLD-PNG');
  const children = [];
  const frameApi = load({
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {
        child.killed = true;
        setImmediate(() => child.emit('close', 1));
      };
      children.push(child);
      return child;
    },
  });
  const task = frameApi.beginFfmpegTask('抓帧取消测试');
  const pending = frameApi.captureFrameToFile(task, dual, 0, out);
  assert.equal(children.length, 1, '抓帧必须真的启动 ffmpeg 子进程');
  assert.equal(frameApi.isTaskRunning(), true);
  assert.equal(frameApi.cancelCurrentTask(), true);
  const result = await pending;
  frameApi.endFfmpegTask(task);
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(children[0].killed, true, '取消必须终结实际子进程');
  assert.equal(fs.readFileSync(out, 'utf8'), 'OLD-PNG');
});

test('录屏转 MP4：输出已由 uniqueOutputPath 分配，执行参数使用 -n', () => {
  const src = fs.readFileSync(path.join(repo, 'main/ffmpeg.js'), 'utf8');
  const start = src.indexOf('async function runRecordRemux');
  const body = src.slice(start, src.indexOf('// 抓帧到指定路径', start));
  assert.ok(start >= 0 && body.length > 0);
  assert.match(body, /\['-hide_banner', '-n', '-i'/, '重封装必须用 -n 防止分配后被新文件占位覆盖');
  assert.ok(!/'-y'/.test(body), '重封装不应再无条件覆盖');
});

test('打包：运行时保留五种界面语言的 pak，Fuses 与 ignore 规则不动', () => {
  const src = fs.readFileSync(path.join(repo, 'forge.config.js'), 'utf8');
  const fnSrc = src.slice(src.indexOf('const RUNTIME_LOCALES'), src.indexOf('// 额外资源清单'));
  const root = fs.mkdtempSync(path.join(temp, 'trim-runtime-'));
  const buildPath = path.join(root, 'resources', 'app');
  const localesDir = path.join(root, 'locales');
  fs.mkdirSync(buildPath, { recursive: true });
  fs.mkdirSync(localesDir, { recursive: true });
  const paks = ['zh-CN', 'zh-TW', 'en-US', 'ja', 'ko', 'fr', 'de-CH', 'ru'];
  for (const lng of paks) fs.writeFileSync(path.join(localesDir, `${lng}.pak`), lng);
  fs.writeFileSync(path.join(localesDir, 'resources.pak'), 'resources');
  for (const f of ['dxcompiler.dll', 'dxil.dll', 'LICENSES.chromium.html', 'keep-me.txt']) {
    fs.writeFileSync(path.join(root, f), f);
  }
  const ctx = { fs, path, console: { log() {} }, module: { exports: {} } };
  vm.createContext(ctx);
  vm.runInContext(`${fnSrc}\nmodule.exports = trimRuntime;`, ctx);
  ctx.module.exports(buildPath);

  assert.deepEqual(fs.readdirSync(localesDir).sort(), [
    'en-US.pak', 'ja.pak', 'ko.pak', 'zh-CN.pak', 'zh-TW.pak',
  ]);
  assert.equal(fs.existsSync(path.join(root, 'dxcompiler.dll')), false);
  assert.equal(fs.existsSync(path.join(root, 'dxil.dll')), false);
  assert.equal(fs.existsSync(path.join(root, 'LICENSES.chromium.html')), false);
  assert.equal(fs.existsSync(path.join(root, 'keep-me.txt')), true, '无关文件不应被清理');

  // 本轮明确不动 Fuses 与 asar ignore（防止以后顺手改坏安全配置/包体积）
  assert.match(src, /new FusesPlugin\(/);
  assert.match(src, /RunAsNode[\s\S]{0,5}:\s*false/);
  assert.match(src, /\/\^\\\/bin\(\$\|\\\/\)\//);
  assert.match(src, /\/\^\\\/tools\(\$\|\\\/\)\//);
});

test('单实例：第二个实例退出，激活时恢复并聚焦已有窗口', () => {
  const src = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
  assert.match(src, /app\.requestSingleInstanceLock\(\)/);
  assert.match(src, /if \(!hasSingleInstanceLock\) \{\s*app\.quit\(\);/, '拿不到锁的第二实例必须退出');
  assert.match(src, /app\.on\('second-instance'/, '必须处理第二实例激活');
  assert.match(src, /\.isMinimized\(\)\) win\.restore\(\)[\s\S]{0,120}win\.show\(\)[\s\S]{0,80}win\.focus\(\)/);
  assert.match(src, /app\.on\('activate'/, 'macOS activate 逻辑必须保留');
  assert.match(src, /app\.on\('before-quit'/, '退出清理逻辑必须保留');
});
