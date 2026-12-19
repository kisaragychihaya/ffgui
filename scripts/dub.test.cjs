'use strict';

// 运行：node --test scripts/dub.test.cjs
// 字幕配音（dub）主进程测试：纯函数（字幕解析 / ffmpeg 参数 / 模型 URL / 任务
// 校验）直接 require；服务层用 vm 加载并替换 require('./ffmpeg')、child_process
// 的 spawn 与 electron，TTS 引擎用一个真实的本地 http 桩替代（不跑真模型、不下载
// 任何模型、不调用真实 ffmpeg）。

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const repo = path.resolve(__dirname, '..');
const dub = require(path.join(repo, 'main', 'dub.js'));
// 主进程 i18n 的默认语言是回退语言 zh-CN（测试进程不调 init），文案断言取词典原文
const ZH_DUB = JSON.parse(
  fs.readFileSync(path.join(repo, 'locales', 'zh-CN.json'), 'utf8'),
).main.dub;

const tempRoots = [];
const openServers = new Set();
after(() => {
  for (const server of openServers) {
    try {
      server.close();
    } catch {
      // 已关闭
    }
  }
  for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffgui-dub-'));
  tempRoots.push(dir);
  return dir;
}

// ---------- 字幕样例 ----------

const SRT_SAMPLE = [
  '1',
  '00:00:01,000 --> 00:00:03,500 X1:100 X2:200 Y1:50 Y2:60',
  '<i>第一条</i>字幕',
  '第二行文本',
  '',
  '2',
  '00:00:05,250 --> 00:00:07,000',
  '第二条字幕',
  '',
  // 乱序：时间更早
  '3',
  '00:00:00,500 --> 00:00:01,000',
  '最早的一条',
  '',
  // 非法条目：结束早于开始，应被丢弃
  '4',
  '00:00:09,000 --> 00:00:08,000',
  '非法时间',
  '',
  // 空文本条目应被丢弃
  '5',
  '00:00:10,000 --> 00:00:11,000',
  '   ',
].join('\r\n');

test('字幕解析 srt：剥标签、多行拼空格、丢非法条目、按开始时间排序', () => {
  const cues = dub.parseSubtitleCues(SRT_SAMPLE, 'srt');
  assert.equal(cues.length, 3);
  // 排序后 index 从 1 重排
  assert.deepEqual(cues.map((cue) => cue.text), ['最早的一条', '第一条字幕 第二行文本', '第二条字幕']);
  assert.deepEqual(cues.map((cue) => cue.startMs), [500, 1000, 5250]);
  assert.deepEqual(cues.map((cue) => cue.endMs), [1000, 3500, 7000]);
  assert.deepEqual(cues.map((cue) => cue.index), [1, 2, 3]);
  // 扩展名大小写与带点写法都接受
  assert.equal(dub.parseSubtitleCues(SRT_SAMPLE, '.SRT').length, 3);
});

const VTT_SAMPLE = [
  'WEBVTT',
  'Kind: captions',
  'Language: zh',
  '',
  'NOTE 这是注释块',
  '不应被当成台词',
  '',
  'STYLE',
  '::cue { color: yellow }',
  '',
  'cue-1',
  '00:01.000 --> 00:03.000 align:start position:0%',
  '短格式时间戳',
  '',
  '00:00:05.500 --> 00:00:07.250',
  '带<v 说话人>标签</v>的第二条',
].join('\n');

test('字幕解析 vtt：跳过 WEBVTT 头与 NOTE/STYLE 块，兼容 MM:SS.mmm', () => {
  const cues = dub.parseSubtitleCues(VTT_SAMPLE, 'vtt');
  assert.equal(cues.length, 2);
  assert.equal(cues[0].startMs, 1000);
  assert.equal(cues[0].endMs, 3000);
  assert.equal(cues[0].text, '短格式时间戳');
  assert.equal(cues[1].startMs, 5500);
  assert.equal(cues[1].endMs, 7250);
  assert.equal(cues[1].text, '带标签的第二条');
});

// Events 的列顺序故意与默认不同，验证按 Format: 行取列而不是硬编码列号
const ASS_SAMPLE = [
  '[Script Info]',
  'Title: 测试',
  'ScriptType: v4.00+',
  '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize',
  'Style: Default,Arial,20',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  'Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,这是一条注释不是台词',
  'Dialogue: 0,0:00:01.50,0:00:04.00,Default,,0,0,0,,{\\pos(400,570)}你好，\\N世界',
  'Dialogue: 0,0:00:00.10,0:00:01.00,Default,,0,0,0,,最早的台词',
].join('\r\n');

test('字幕解析 ass：按 Format 行取列、剥覆盖块、\\N 转空格、跳过 Comment', () => {
  const cues = dub.parseSubtitleCues(ASS_SAMPLE, 'ass');
  assert.equal(cues.length, 2);
  assert.equal(cues[0].startMs, 100);
  assert.equal(cues[0].endMs, 1000);
  assert.equal(cues[0].text, '最早的台词');
  assert.equal(cues[1].startMs, 1500);
  assert.equal(cues[1].endMs, 4000);
  assert.equal(cues[1].text, '你好， 世界');
  // ssa 走同一套解析
  assert.equal(dub.parseSubtitleCues(ASS_SAMPLE, 'ssa').length, 2);
});

test('字幕解析 ass：列顺序打乱也能取到正确字段', () => {
  const source = [
    '[Events]',
    'Format: Start, End, Text, Layer',
    'Dialogue: 0:00:02.00,0:00:03.00,打乱的列顺序,0',
  ].join('\n');
  const cues = dub.parseSubtitleCues(source, 'ass');
  assert.equal(cues.length, 1);
  assert.equal(cues[0].startMs, 2000);
  assert.equal(cues[0].endMs, 3000);
  assert.equal(cues[0].text, '打乱的列顺序');
});

test('字幕解析：空内容得空数组，非法扩展名报错', () => {
  assert.deepEqual(dub.parseSubtitleCues('', 'srt'), []);
  assert.deepEqual(dub.parseSubtitleCues('\n\n\n', 'vtt'), []);
  assert.throws(() => dub.parseSubtitleCues('x', 'txt'), (err) => err.code === 'FFGUI_DUB_SUBTITLE_FORMAT');
  assert.throws(() => dub.parseSubtitleCues('x', ''), (err) => err.code === 'FFGUI_DUB_SUBTITLE_FORMAT');
});

test('字幕解析：单条截 500 字符，总数上限 1000', () => {
  const longText = 'a'.repeat(900);
  const one = dub.parseSubtitleCues(`1\n00:00:00,000 --> 00:00:02,000\n${longText}\n`, 'srt');
  assert.equal(one[0].text.length, dub.MAX_CUE_CHARS);

  const make = (count) => {
    const blocks = [];
    for (let i = 0; i < count; i += 1) {
      const start = String(Math.floor(i / 3600)).padStart(2, '0');
      const mm = String(Math.floor((i % 3600) / 60)).padStart(2, '0');
      const ss = String(i % 60).padStart(2, '0');
      const end = String((i % 60) + 1).padStart(2, '0');
      blocks.push(`${i + 1}\n${start}:${mm}:${ss},000 --> ${start}:${mm}:${end},000\ntext ${i}\n`);
    }
    return blocks.join('\n');
  };
  assert.equal(dub.parseSubtitleCues(make(1000), 'srt').length, 1000);
  assert.throws(
    () => dub.parseSubtitleCues(make(1001), 'srt'),
    (err) => err.code === 'FFGUI_DUB_TOO_MANY_CUES',
  );
});

// ---------- 组装 / 混流参数 ----------

function filterGraph(args) {
  const idx = args.indexOf('-filter_complex');
  assert.ok(idx >= 0, '必须带 -filter_complex');
  return args[idx + 1];
}

test('组配音轨：≤100 条时单次 amix，adelay 毫秒正确，含 -n 与进度', () => {
  const entries = [
    { path: '/tmp/cue_0001.wav', startMs: 0 },
    { path: '/tmp/cue_0002.wav', startMs: 1500 },
    { path: '/tmp/cue_0003.wav', startMs: 63000 },
  ];
  const args = dub.buildDubAssemblyArgs({ wavEntries: entries, durationMs: 70000, outPath: '/tmp/dub.wav' });
  const graph = filterGraph(args);
  assert.match(graph, /\[0:a\]adelay=0\|all\[cue0\]/);
  assert.match(graph, /\[1:a\]adelay=1500\|all\[cue1\]/);
  assert.match(graph, /\[2:a\]adelay=63000\|all\[cue2\]/);
  assert.match(graph, /\[cue0\]\[cue1\]\[cue2\]amix=inputs=3:normalize=0/);
  assert.ok(!graph.includes('concat='), '单组不应出现 concat');
  assert.match(graph, /atrim=start=0:end=70/);
  // 三个输入 + 输出在最后
  assert.deepEqual(args.filter((a) => a === '-i').length, 3);
  assert.equal(args[args.length - 1], '/tmp/dub.wav');
  assert.ok(args.includes('-n'));
  assert.ok(args.includes('-nostats'));
  const progressIdx = args.indexOf('-progress');
  assert.equal(args[progressIdx + 1], 'pipe:1');
  assert.equal(args[args.indexOf('-c:a') + 1], 'pcm_s16le');
  assert.equal(args[args.indexOf('-ar') + 1], '48000');
  assert.equal(args[args.indexOf('-ac') + 1], '1');
});

test('组配音轨：>100 条时按 100 条分组 amix 并 concat', () => {
  const entries = Array.from({ length: 150 }, (_, i) => ({
    path: `/tmp/cue_${String(i + 1).padStart(4, '0')}.wav`,
    startMs: i * 1000,
  }));
  const args = dub.buildDubAssemblyArgs({
    wavEntries: entries, durationMs: 160000, outPath: '/tmp/dub.wav',
  });
  const graph = filterGraph(args);
  assert.equal(args.filter((a) => a === '-i').length, 150);
  assert.equal((graph.match(/amix=inputs=100:normalize=0/g) || []).length, 1);
  assert.equal((graph.match(/amix=inputs=50:normalize=0/g) || []).length, 1);
  assert.match(graph, /concat=n=2:v=0:a=1/);
  // 第二组从第 100 条（100000ms）开始，第一组切片终点也是它
  assert.match(graph, /atrim=start=0:end=100,/);
  assert.match(graph, /atrim=start=100:end=160,/);
  assert.match(graph, /\[149:a\]adelay=149000\|all\[cue149\]/);
  assert.ok(args.includes('-n'));
});

test('组配音轨：空条目或非法时长直接报错', () => {
  assert.throws(() => dub.buildDubAssemblyArgs({ wavEntries: [], durationMs: 1000, outPath: 'x.wav' }),
    (err) => err.code === 'FFGUI_DUB_INVALID_JOB');
  assert.throws(() => dub.buildDubAssemblyArgs({
    wavEntries: [{ path: 'a.wav', startMs: 0 }], durationMs: 0, outPath: 'x.wav',
  }), (err) => err.code === 'FFGUI_DUB_INVALID_JOB');
});

test('混流：新音轨序号 = 源音频流数，MP4 字幕转 mov_text、MKV 原样复制', () => {
  const mp4 = dub.buildDubMuxArgs({
    video: '/v/a.mp4',
    audioWav: '/tmp/dub.wav',
    outPath: '/v/a_dub.mp4',
    sourceAudioCount: 2,
    language: 'chinese',
    title: '配音',
  });
  assert.deepEqual(mp4.slice(0, 13), [
    '-hide_banner', '-i', '/v/a.mp4', '-i', '/tmp/dub.wav',
    '-map', '0', '-map', '1:a:0', '-c', 'copy', '-c:a:2', 'aac',
  ]);
  assert.equal(mp4[mp4.indexOf('-b:a:2') + 1], '192k');
  assert.equal(mp4[mp4.indexOf('-ar') + 1], '48000');
  assert.equal(mp4[mp4.indexOf('-ac') + 1], '2');
  // MP4 的 mov muxer 只认 ISO 639-2 三字母码，两字母的 zh 会被静默丢弃（实测）
  assert.equal(mp4[mp4.indexOf('-metadata:s:a:2') + 1], 'language=zho');
  assert.equal(mp4[mp4.indexOf('-metadata:s:a:2', mp4.indexOf('-metadata:s:a:2') + 1) + 1], 'title=配音');
  assert.equal(mp4[mp4.indexOf('-c:s') + 1], 'mov_text');
  assert.ok(mp4.includes('-n'));
  assert.ok(mp4.includes('-nostats'));
  assert.equal(mp4[mp4.indexOf('-progress') + 1], 'pipe:1');
  assert.equal(mp4[mp4.length - 1], '/v/a_dub.mp4');

  const mkv = dub.buildDubMuxArgs({
    video: '/v/a.mkv', audioWav: '/tmp/dub.wav', outPath: '/v/a_dub.mkv', sourceAudioCount: 0,
    language: 'chinese',
  });
  assert.equal(mkv[mkv.indexOf('-c:a:0') + 1], 'aac');
  assert.equal(mkv[mkv.indexOf('-c:s') + 1], 'copy');
  // MKV 用 BCP 47 两字母码
  assert.equal(mkv[mkv.indexOf('-metadata:s:a:0') + 1], 'language=zh');
  // 不保留字幕时用 -sn 而不是转换
  const noSub = dub.buildDubMuxArgs({
    video: '/v/a.mp4', audioWav: '/tmp/dub.wav', outPath: '/v/a_dub.mp4', keepSubtitle: false,
  });
  assert.ok(noSub.includes('-sn'));
  assert.ok(!noSub.includes('-c:s'));
});

test('混流：配音轨设为默认音轨，源音轨全部摘掉 default（否则播放器放原声）', () => {
  // 源 2 条音轨：两条都要摘 default，配音（a:2）成为唯一默认
  const two = dub.buildDubMuxArgs({
    video: '/v/a.mkv', audioWav: '/tmp/dub.wav', outPath: '/v/a_dub.mkv', sourceAudioCount: 2,
  });
  assert.equal(two[two.indexOf('-disposition:a:0') + 1], '0');
  assert.equal(two[two.indexOf('-disposition:a:1') + 1], '0');
  assert.equal(two[two.indexOf('-disposition:a:2') + 1], 'default');
  assert.equal(two.filter((arg) => arg === '-disposition:a:2').length, 1, '配音只能声明一次');

  // 源无音轨：配音是第 0 条，直接设默认且不该去摘自己的 default
  const none = dub.buildDubMuxArgs({
    video: '/v/a.mp4', audioWav: '/tmp/dub.wav', outPath: '/v/a_dub.mp4', sourceAudioCount: 0,
  });
  assert.equal(none[none.indexOf('-disposition:a:0') + 1], 'default');
  assert.equal(none.filter((arg) => /^-disposition:a:\d+$/.test(arg)).length, 1);

  // 默认音轨声明必须排在输出文件名之前（输出选项的位置敏感）
  for (const args of [two, none]) {
    const idx = args.findIndex((arg) => arg.startsWith('-disposition:'));
    assert.ok(idx < args.length - 1, '文件名必须是最后一个参数');
  }
});

// ---------- 混音分支（mix=true） ----------

test('混音：源有音轨时用 volume + amix 合成唯一音轨，不再保留源音轨', () => {
  const args = dub.buildDubMuxArgs({
    video: '/v/a.mp4',
    audioWav: '/tmp/dub.wav',
    outPath: '/v/a_dub.mp4',
    sourceAudioCount: 1,
    language: 'chinese',
    title: '配音',
    mix: true,
    mixVolumeDb: -6,
  });
  const filter = args[args.indexOf('-filter_complex') + 1];
  // 只调配音侧（[1:a] 是 dub.wav），源音轨原样进 amix
  assert.ok(filter.includes('volume=-6dB'), filter);
  assert.ok(filter.includes('[1:a]volume=-6dB[dub]'), filter);
  assert.ok(filter.includes('[0:a:0][dub]amix=inputs=2:duration=longest:normalize=0[mixout]'), filter);
  // normalize=0：不做二次归一（否则 amix 会把两路一起压低）
  assert.ok(!filter.includes('normalize=1'), filter);

  // 映射：画面 + 混音结果 + 字幕；源音轨不再单独 map。MP4 没有附件概念，
  // 不带 -map 0:t?（带了 muxer 会报 codec not currently supported in container）
  const maps = args.reduce((acc, arg, i) => (arg === '-map' ? acc.concat(args[i + 1]) : acc), []);
  assert.deepEqual(maps, ['0:v', '[mixout]', '0:s?']);
  assert.ok(!args.includes('0:t?'), 'MP4 输出不映射附件流');
  assert.ok(!args.includes('-c:t'), 'MP4 输出不设附件编码器');
  assert.ok(!args.includes('1:a:0'), '混音分支不该再 map 配音轨为独立音轨');
  assert.ok(!args.some((arg) => arg === '-map' && args[args.indexOf(arg) + 1] === '0'),
    '混音分支不该用 -map 0 保留源全部流');
  // 视频复制、音频只有一次重编码（-c:a 不带流序号），落成 48kHz 立体声
  assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
  assert.equal(args[args.indexOf('-c:a') + 1], 'aac');
  assert.equal(args.filter((arg) => arg === '-c:a').length, 1);
  assert.ok(!args.some((arg) => /^-c:a:\d+$/.test(arg)), '混音只有一条音轨，不按流序号写 -c:a:N');
  assert.ok(!args.includes('-c'), '不能再用 -c copy 把音频原样拷走');
  assert.equal(args[args.indexOf('-ar') + 1], '48000');
  assert.equal(args[args.indexOf('-ac') + 1], '2');
  // 唯一音轨的元数据与默认 disposition
  assert.equal(args[args.indexOf('-metadata:s:a:0') + 1], 'language=zho');
  assert.equal(args[args.indexOf('-metadata:s:a:0', args.indexOf('-metadata:s:a:0') + 1) + 1], 'title=配音');
  assert.equal(args[args.indexOf('-disposition:a:0') + 1], 'default');
  assert.equal(args.filter((arg) => /^-disposition:a:\d+$/.test(arg)).length, 1);
  assert.equal(args.filter((arg) => arg === '-i').length, 2);
  assert.equal(args[args.length - 1], '/v/a_dub.mp4');
});

test('混音：音量恒写出来（0 dB 也写），MKV 用 BCP 47 码且字幕/附件原样复制', () => {
  const args = dub.buildDubMuxArgs({
    video: '/v/a.mkv', audioWav: '/tmp/dub.wav', outPath: '/v/a_dub.mkv', sourceAudioCount: 2,
    language: 'chinese', mix: true,
  });
  const filter = args[args.indexOf('-filter_complex') + 1];
  // 默认 mixVolumeDb = 0：仍是恒等变换，但要显式写出来（命令可复现）
  assert.ok(filter.includes('volume=0dB'), filter);
  // 源 2 条音轨也只取第一条进 amix（-map 0:v 只保留画面）
  assert.ok(filter.includes('[0:a:0]'), filter);
  assert.equal(args[args.indexOf('-metadata:s:a:0') + 1], 'language=zh');
  assert.equal(args[args.indexOf('-c:s') + 1], 'copy');
  // MKV 能装附件流（attachment，含字幕用的字体）：混音分支没有 -map 0 兜底，
  // 必须显式 map 并原样复制，否则字体整批丢掉
  const maps = args.reduce((acc, arg, i) => (arg === '-map' ? acc.concat(args[i + 1]) : acc), []);
  assert.deepEqual(maps, ['0:v', '[mixout]', '0:s?', '0:t?']);
  assert.equal(args[args.indexOf('-c:t') + 1], 'copy');
  // 不保留字幕时附件仍要带上（字体与字幕是两件事）
  const noSubMkv = dub.buildDubMuxArgs({
    video: '/v/a.mkv', audioWav: '/tmp/dub.wav', outPath: '/v/a_dub.mkv', sourceAudioCount: 1,
    mix: true, keepSubtitle: false,
  });
  const noSubMaps = noSubMkv.reduce((acc, arg, i) => (arg === '-map' ? acc.concat(noSubMkv[i + 1]) : acc), []);
  assert.deepEqual(noSubMaps, ['0:v', '[mixout]', '0:t?']);
  assert.equal(noSubMkv[noSubMkv.indexOf('-c:t') + 1], 'copy');
  assert.ok(noSubMkv.includes('-sn'));
  // 不保留字幕：不带字幕 map，并显式 -sn
  const noSub = dub.buildDubMuxArgs({
    video: '/v/a.mp4', audioWav: '/tmp/dub.wav', outPath: '/v/a_dub.mp4', sourceAudioCount: 1,
    mix: true, keepSubtitle: false,
  });
  assert.ok(!noSub.includes('0:s?'));
  assert.ok(noSub.includes('-sn'));
  assert.ok(!noSub.includes('-c:s'));
});

test('混音：源无音轨时退化为单条配音轨（不走 amix）', () => {
  const args = dub.buildDubMuxArgs({
    video: '/v/a.mp4', audioWav: '/tmp/dub.wav', outPath: '/v/a_dub.mp4',
    sourceAudioCount: 0, mix: true, mixVolumeDb: -6, language: 'chinese',
  });
  // 没有原声可混：仍走多轨分支（此时它本就只有配音一条），不生成 filter_complex
  assert.ok(!args.includes('-filter_complex'));
  assert.equal(args[args.indexOf('-map') + 1], '0');
  assert.equal(args[args.indexOf('-map', args.indexOf('-map') + 1) + 1], '1:a:0');
  assert.equal(args[args.indexOf('-c:a:0') + 1], 'aac');
  assert.equal(args[args.indexOf('-disposition:a:0') + 1], 'default');
  // 退化分支不加音量滤镜（没有原声可平衡，见 buildDubMixArgs 注释）
  assert.ok(!args.some((arg) => String(arg).includes('volume=')));
});

// ---------- 引擎返回的 WAV 与音量校验 ----------

test('WAV 校验：合法音频通过，空 data 段/非 RIFF/截断响应都判失败', () => {
  const okWav = dub.inspectWavBuffer(wavBytes());
  assert.equal(okWav.ok, true);
  assert.equal(okWav.dataBytes, 16);
  assert.equal(okWav.sampleRate, 24000);
  assert.equal(okWav.channels, 1);

  // 引擎 200 + 合法 RIFF 但没有任何采样：不能当成功，否则整条字幕静音落盘
  const empty = dub.inspectWavBuffer(wavBytes(0));
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'empty');

  assert.equal(dub.inspectWavBuffer(Buffer.from('<html>error</html>')).reason, 'notRiff');
  assert.equal(dub.inspectWavBuffer(Buffer.alloc(0)).reason, 'notRiff');
  assert.equal(dub.inspectWavBuffer(null).reason, 'notRiff');
  // 声明了 1000 字节 data 但实际只到 4 字节：按真实长度算，仍算有声但字节数不撒谎
  const truncated = Buffer.concat([wavBytes(0).subarray(0, 44), Buffer.alloc(4)]);
  truncated.writeUInt32LE(1000, 40);
  const cut = dub.inspectWavBuffer(truncated);
  assert.equal(cut.ok, true);
  assert.equal(cut.dataBytes, 4);
});

test('WAV 校验：LIST 等附加块插在 fmt 与 data 之间也能正确取到 data', () => {
  const base = wavBytes(8);
  const fmtChunk = base.subarray(12, 36);
  const listPayload = Buffer.from('INFOIART28', 'latin1');
  const listHeader = Buffer.alloc(8);
  listHeader.write('LIST', 0, 'latin1');
  listHeader.writeUInt32LE(listPayload.length, 4);
  const dataChunk = Buffer.alloc(8);
  dataChunk.write('data', 0, 'latin1');
  dataChunk.writeUInt32LE(8, 4);
  const payload = Buffer.concat([fmtChunk, listHeader, listPayload, dataChunk, Buffer.alloc(8)]);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'latin1');
  riff.writeUInt32LE(4 + payload.length, 4);
  riff.write('WAVE', 8, 'latin1');
  const info = dub.inspectWavBuffer(Buffer.concat([riff, payload]));
  assert.equal(info.ok, true);
  assert.equal(info.dataBytes, 8);
  assert.equal(info.sampleRate, 24000);
});

test('音量解析：取 volumedetect 峰值，-inf 与全静音音频都判为静音', () => {
  assert.equal(dub.parseMaxVolumeDb('[Parsed_volumedetect_0 @ 0x1] max_volume: -18.0 dB'), -18);
  assert.equal(dub.parseMaxVolumeDb('mean_volume: -24.9 dB\nmax_volume: -3.2 dB'), -3.2);
  // 16bit 绝对静音实测报 -91.0 dB，不是 -inf
  assert.equal(dub.parseMaxVolumeDb('max_volume: -91.0 dB'), -91);
  assert.equal(dub.parseMaxVolumeDb('max_volume: -inf dB'), -Infinity);
  // 解析不出时返回 null，调用方放行
  assert.equal(dub.parseMaxVolumeDb(''), null);
  assert.equal(dub.parseMaxVolumeDb('n_samples: 0'), null);
  assert.equal(dub.SILENT_MAX_DB, -60);
  assert.ok(-91 <= dub.SILENT_MAX_DB);
  assert.ok(-18 > dub.SILENT_MAX_DB);
});

test('语言到 BCP 47 的映射', () => {
  assert.equal(dub.languageToBcp47('chinese'), 'zh');
  assert.equal(dub.languageToBcp47('Chinese'), 'zh');
  assert.equal(dub.languageToBcp47('english'), 'en');
  assert.equal(dub.languageToBcp47('japanese'), 'ja');
  assert.equal(dub.languageToBcp47('korean'), 'ko');
  assert.equal(dub.languageToBcp47('auto'), 'und');
  assert.equal(dub.languageToBcp47('klingon'), 'und');
  // MP4 系列切成 ISO 639-2 三字母码，其他容器保留 BCP 47
  assert.equal(dub.containerLanguageTag('chinese', 'mp4'), 'zho');
  assert.equal(dub.containerLanguageTag('chinese', 'mov'), 'zho');
  assert.equal(dub.containerLanguageTag('japanese', 'MKV'), 'ja');
  assert.equal(dub.containerLanguageTag('chinese', 'mkv'), 'zh');
  assert.equal(dub.containerLanguageTag('auto', 'mp4'), 'und');
  assert.equal(dub.containerLanguageTag('klingon', 'mp4'), 'und');
});

test('容器扩展名：same 沿用 mp4/mkv，其他源一律 mp4', () => {
  assert.equal(dub.resolveContainerExt('same', '/v/a.mp4'), 'mp4');
  assert.equal(dub.resolveContainerExt('same', '/v/a.MKV'), 'mkv');
  assert.equal(dub.resolveContainerExt('same', '/v/a.avi'), 'mp4');
  assert.equal(dub.resolveContainerExt('mp4', '/v/a.mkv'), 'mp4');
  assert.equal(dub.resolveContainerExt('mkv', '/v/a.mp4'), 'mkv');
});

test('输出路径：撞名加序号，并避开输入文件', () => {
  const dir = tempDir();
  const fsStub = { existsSync: (file) => fs.existsSync(file) };
  const first = path.join(dir, 'movie_dub.mp4');
  fs.writeFileSync(first, '');
  const reserved = new Set();
  reserved.add(path.resolve(path.join(dir, 'movie_dub_2.mp4')).toLowerCase());
  const out = dub.uniqueOutputPath(first, reserved, fsStub);
  assert.equal(path.basename(out), 'movie_dub_3.mp4');
});

// ---------- 模型与引擎路径 ----------

test('模型下载地址：三个源各自的仓库路径（customvoice 模型）', () => {
  const talker = dub.talkerFileName('Q4_K_M');
  // 用 customvoice 而非 base：base 没有固定说话人，音色随机
  assert.equal(talker, 'qwen-talker-1.7b-customvoice-Q4_K_M.gguf');
  assert.equal(dub.tokenizerFileName('Q8_0'), 'qwen-tokenizer-12hz-Q8_0.gguf');
  assert.equal(
    dub.modelDownloadUrl(talker, 'official'),
    `https://huggingface.co/Serveurperso/Qwen3-TTS-GGUF/resolve/main/${talker}`,
  );
  assert.equal(
    dub.modelDownloadUrl(talker, 'hfmirror'),
    `https://hf-mirror.com/Serveurperso/Qwen3-TTS-GGUF/resolve/main/${talker}`,
  );
  // ModelScope 是第三方搬运仓库：路径带 models/ 前缀，分支是 master
  assert.equal(
    dub.modelDownloadUrl(talker, 'modelscope'),
    `https://modelscope.cn/models/leletxh/Qwen3-TTS-GGUF/resolve/master/${talker}`,
  );
  // 未识别的 mirror 值按 official 处理
  assert.ok(dub.modelDownloadUrl(talker, 'whatever').startsWith('https://huggingface.co/'));
  // 非 official/hfmirror 的一律回 official（含已废弃的旧值 'mirror' 与 modelscope 以外的新值）
  assert.ok(dub.modelDownloadUrl(talker, 'mirror').startsWith('https://huggingface.co/'));
});

test('模型下载地址：ModelScope 缺 Q4_K_M 时回退 hf-mirror', () => {
  const talkerQ8 = dub.talkerFileName('Q8_0');
  const tokenizerQ8 = dub.tokenizerFileName('Q8_0');
  const talkerQ4 = dub.talkerFileName('Q4_K_M');
  const tokenizerQ4 = dub.tokenizerFileName('Q4_K_M');
  // Q8_0 在 ModelScope 上有，两个文件都走 ModelScope
  for (const file of [talkerQ8, tokenizerQ8]) {
    assert.equal(
      dub.resolveModelDownload(file, 'modelscope'),
      `https://modelscope.cn/models/leletxh/Qwen3-TTS-GGUF/resolve/master/${file}`,
    );
  }
  // Q4_K_M 的两个 gguf 在 ModelScope 缺文件，改走 hf-mirror
  for (const file of [talkerQ4, tokenizerQ4]) {
    assert.equal(
      dub.resolveModelDownload(file, 'modelscope'),
      `https://hf-mirror.com/Serveurperso/Qwen3-TTS-GGUF/resolve/main/${file}`,
    );
  }
  // 明确选了别的源就不回退
  assert.ok(dub.resolveModelDownload(talkerQ4, 'hfmirror').startsWith('https://hf-mirror.com/'));
  assert.ok(dub.resolveModelDownload(talkerQ4, 'official').startsWith('https://huggingface.co/'));
  assert.ok(dub.resolveModelDownload(talkerQ8, 'official').startsWith('https://huggingface.co/'));
  // 未识别的源按 official，也不触发回退
  assert.ok(dub.resolveModelDownload(talkerQ4, 'whatever').startsWith('https://huggingface.co/'));
});

test('镜像源归一：三个合法值原样返回，其余回 official', () => {
  for (const mode of ['official', 'hfmirror', 'modelscope']) {
    assert.equal(dub.normalizeMirrorMode(mode), mode);
  }
  for (const bad of ['mirror', 'ModelScope', '', undefined, null, 'hf-mirror.net']) {
    assert.equal(dub.normalizeMirrorMode(bad), 'official');
  }
});

test('aria2 进度：解析真实 readout 的尺寸对，缺尺寸时按百分比换算', () => {
  // 真实 aria2c 1.37 的输出（readout 走 stdout，按 \r 原地刷新）
  assert.deepEqual(
    dub.parseAria2Readout('[#1 SIZE:1.5MiB/114MiB(1%) CN:4 DL:1.4MiB ETA:1m20s]'),
    { receivedBytes: Math.round(1.5 * 1024 * 1024), totalBytes: 114 * 1024 * 1024 },
  );
  assert.deepEqual(
    dub.parseAria2Readout('[#2089b0 0B/1000KiB(0%) CN:1 DL:0B]'),
    { receivedBytes: 0, totalBytes: 1000 * 1024 },
  );
  // 只有百分比时用上次已知总大小换算
  assert.deepEqual(
    dub.parseAria2Readout('[#1 SIZE:(50%) CN:4]', 1000),
    { receivedBytes: 500, totalBytes: 1000 },
  );
  // 不知道总大小时退化为 0/0，调用方沿用上一次进度
  assert.deepEqual(dub.parseAria2Readout('[#1 SIZE:(50%)]'), { receivedBytes: 0, totalBytes: 0 });
  // 非进度行（日志 / 空行）不产出进度
  assert.equal(dub.parseAria2Readout('[NOTICE] Download complete: x.gguf'), null);
  assert.equal(dub.parseAria2Readout(''), null);
});

test('引擎路径：环境变量优先，Windows 开发/打包路径不同，Linux 回退 PATH', () => {
  const root = tempDir();
  const devApp = { isPackaged: false, getAppPath: () => root };
  fs.mkdirSync(path.join(root, 'bin', 'tts'), { recursive: true });
  const devBin = path.join(root, 'bin', 'tts', 'tts-server.exe');
  fs.writeFileSync(devBin, '');
  assert.equal(dub.getTtsServerPath({ env: {}, platform: 'win32', app: devApp }), devBin);
  assert.equal(
    dub.getTtsServerPath({ env: { FFGUI_TTS_SERVER: '/custom/tts-server' }, platform: 'win32', app: devApp }),
    '/custom/tts-server',
  );
  // 找不到时 Windows/macOS 返回 null（缺失），Linux 回退裸名
  assert.equal(dub.getTtsServerPath({ env: {}, platform: 'win32', app: { isPackaged: true, getAppPath: () => path.join(root, 'nope') } }), null);
  assert.equal(dub.getTtsServerPath({ env: {}, platform: 'linux', app: { getAppPath: () => path.join(root, 'nope') } }), 'tts-server');
});

test('内置 aria2c 路径：Windows/macOS 有，开发走 bin/aria2，打包看 extraResource 布局', () => {
  const root = tempDir();
  const devExe = path.join(root, 'bin', 'aria2', 'aria2c.exe');
  fs.mkdirSync(path.dirname(devExe), { recursive: true });
  fs.writeFileSync(devExe, '');
  const devApp = { isPackaged: false, getAppPath: () => root };
  assert.equal(dub.getBundledAria2Path({ app: devApp, platform: 'win32' }), devExe);

  // 打包态：extraResource 把 bin/aria2/ 映射成 resources/aria2/
  const resources = path.join(root, 'resources');
  const packedExe = path.join(resources, 'aria2', 'aria2c.exe');
  fs.mkdirSync(path.dirname(packedExe), { recursive: true });
  fs.writeFileSync(packedExe, '');
  const packedApp = { isPackaged: true, getAppPath: () => path.join(root, 'app.asar') };
  assert.equal(
    dub.getBundledAria2Path({ app: packedApp, platform: 'win32', resourcesPath: resources }),
    packedExe,
  );

  // macOS：开发态是可执行文件 aria2c（无扩展名）
  const darwinDevExe = path.join(root, 'bin', 'aria2', 'aria2c');
  fs.writeFileSync(darwinDevExe, '');
  assert.equal(dub.getBundledAria2Path({ app: devApp, platform: 'darwin' }), darwinDevExe);
  // macOS 打包态：extraResource 复制整个 bin/，所以落在 resources/bin/aria2/
  const darwinPacked = path.join(resources, 'bin', 'aria2', 'aria2c');
  fs.mkdirSync(path.dirname(darwinPacked), { recursive: true });
  fs.writeFileSync(darwinPacked, '');
  assert.equal(
    dub.getBundledAria2Path({ app: packedApp, platform: 'darwin', resourcesPath: resources }),
    darwinPacked,
  );
  // 显式 resources/aria2/ 布局也认（将来若给 macOS 加独立 extraResource）
  const darwinExplicit = path.join(resources, 'aria2', 'aria2c');
  fs.mkdirSync(path.dirname(darwinExplicit), { recursive: true });
  fs.writeFileSync(darwinExplicit, '');
  assert.equal(
    dub.getBundledAria2Path({ app: packedApp, platform: 'darwin', resourcesPath: resources }),
    darwinExplicit,
  );

  // Linux 不内置：交给 PATH 探测
  assert.equal(dub.getBundledAria2Path({ app: devApp, platform: 'linux' }), null);
  // Windows 不会命中 macOS 的 resources/bin/aria2/ 布局（可执行文件名不同）
  const darwinOnlyRoot = path.join(root, 'only-darwin-layout');
  fs.mkdirSync(path.join(darwinOnlyRoot, 'bin', 'aria2'), { recursive: true });
  fs.writeFileSync(path.join(darwinOnlyRoot, 'bin', 'aria2', 'aria2c'), '');
  assert.equal(dub.getBundledAria2Path({
    app: packedApp,
    platform: 'win32',
    resourcesPath: darwinOnlyRoot,
  }), null);
  // 文件不存在时不算命中
  assert.equal(dub.getBundledAria2Path({
    app: { isPackaged: false, getAppPath: () => path.join(root, 'nope') },
    platform: 'win32',
  }), null);
  // existsSync 可注入（假 fs 场景）
  assert.equal(dub.getBundledAria2Path({
    app: devApp,
    platform: 'win32',
    fs: { existsSync: () => false },
  }), null);
  assert.equal(dub.getBundledAria2Path({
    app: devApp,
    platform: 'win32',
    fs: { existsSync: () => true },
  }), devExe);
});

test('引擎环境变量：auto 不设 GGML_BACKEND，vulkan/cpu 分别映射', () => {
  assert.equal(dub.backendEnv('auto', {}).GGML_BACKEND, undefined);
  assert.equal(dub.backendEnv('vulkan', {}).GGML_BACKEND, 'Vulkan0');
  assert.equal(dub.backendEnv('cpu', {}).GGML_BACKEND, 'CPU');
  // 沿用父进程其余环境变量，但不污染原对象
  const base = { PATH: '/bin', GGML_BACKEND: 'CUDA0' };
  const out = dub.backendEnv('auto', base);
  assert.equal(out.PATH, '/bin');
  assert.equal(base.GGML_BACKEND, 'CUDA0');
});

test('语言清单：11 项（含 auto），dictKey 带 dub.lang. 前缀', () => {
  assert.equal(dub.LANGUAGES.length, 11);
  assert.deepEqual(dub.LANGUAGES[0], { id: 'auto', dictKey: 'dub.lang.auto' });
  assert.ok(dub.LANGUAGES.some((entry) => entry.id === 'chinese' && entry.dictKey === 'dub.lang.chinese'));
  for (const entry of dub.LANGUAGES) assert.equal(entry.dictKey, `dub.lang.${entry.id}`);
});

test('任务校验：白名单字段与错误码', () => {
  const ok = dub.validateDubJob({ id: 'job_1', video: '/v/a.mp4', subtitle: '/v/a.srt' });
  assert.deepEqual(ok, {
    id: 'job_1',
    video: '/v/a.mp4',
    subtitle: '/v/a.srt',
    language: 'auto',
    backend: 'auto',
    container: 'same',
    variant: '',
    voiceMode: 'preset',
    refAudio: '',
    refText: '',
    speaker: 'Vivian',
    mix: false,
    mixVolumeDb: 0,
  });
  const full = dub.validateDubJob({
    id: 'job_2', video: '/v/a.mp4', subtitle: '/v/a.srt', language: 'Chinese', backend: 'cpu', container: 'mkv', variant: 'q4_k_m', speaker: 'Aiden',
  });
  assert.equal(full.language, 'chinese');
  assert.equal(full.variant, 'Q4_K_M');
  assert.equal(full.speaker, 'Aiden');
  const bad = (job, code) => assert.throws(() => dub.validateDubJob(job), (err) => err.code === code);
  bad({ video: '/v/a.mp4', subtitle: '/v/a.srt' }, 'FFGUI_DUB_INVALID_JOB');
  bad({ id: '../evil', video: '/v/a.mp4', subtitle: '/v/a.srt' }, 'FFGUI_DUB_INVALID_JOB');
  bad({ id: 'x', video: '/v/a.mp4', subtitle: '/v/a.srt', language: 'klingon' }, 'FFGUI_DUB_INVALID_JOB');
  bad({ id: 'x', video: '/v/a.mp4', subtitle: '/v/a.srt', backend: 'cuda' }, 'FFGUI_DUB_INVALID_JOB');
  bad({ id: 'x', video: '/v/a.mp4', subtitle: '/v/a.srt', container: 'avi' }, 'FFGUI_DUB_INVALID_JOB');
  bad({ id: 'x', video: '/v/a.mp4', subtitle: '/v/a.srt', variant: 'F16' }, 'FFGUI_DUB_INVALID_JOB');
  bad(null, 'FFGUI_DUB_INVALID_JOB');
});

test('任务校验：mix 只认布尔 true，mixVolumeDb 越界钳制、类型错回 0', () => {
  const job = (extra) => dub.validateDubJob({
    id: 'x', video: '/v/a.mp4', subtitle: '/v/a.srt', ...extra,
  });
  assert.equal(dub.MIX_VOLUME_MIN_DB, -30);
  assert.equal(dub.MIX_VOLUME_MAX_DB, 12);
  // 默认：不混音（保持多轨）、音量 0 dB
  assert.equal(job({}).mix, false);
  assert.equal(job({}).mixVolumeDb, 0);
  // 混音开关只认布尔 true，字符串 "false"/数字 0 之类都按 false（宽松归一，不报错）
  assert.equal(job({ mix: true }).mix, true);
  for (const value of ['true', 'false', 1, 0, null, undefined, {}, []]) {
    assert.equal(job({ mix: value }).mix, false, `mix=${JSON.stringify(value)} 应为 false`);
  }
  // 音量：区间内原样保留，越界钳到边界（钳制而非报错，见 normalizeMixVolumeDb）
  assert.equal(job({ mix: true, mixVolumeDb: -6 }).mixVolumeDb, -6);
  assert.equal(job({ mix: true, mixVolumeDb: 0 }).mixVolumeDb, 0);
  assert.equal(job({ mix: true, mixVolumeDb: -45 }).mixVolumeDb, -30);
  assert.equal(job({ mix: true, mixVolumeDb: 99 }).mixVolumeDb, 12);
  // 非数值没有可推断的意图，回默认 0（字符串 "-6" 不算数值）
  for (const value of ['-6', NaN, Infinity, -Infinity, null, undefined, {}, true, ['3']]) {
    assert.equal(job({ mix: true, mixVolumeDb: value }).mixVolumeDb, 0,
      `mixVolumeDb=${JSON.stringify(value)} 应回 0`);
  }
  assert.equal(dub.normalizeMixVolumeDb(-3.5), -3.5);
  assert.equal(dub.normalizeMixVolumeDb(-100), -30);
});

test('说话人：九个固定名字、默认 Vivian，非法值回默认而不报错', () => {
  assert.deepEqual(dub.DEFAULT_SPEAKERS, [
    'Serena', 'Vivian', 'Uncle Fu', 'Ryan', 'Aiden',
    'Ono Anna', 'Sohee', 'Eric', 'Dylan',
  ]);
  assert.equal(dub.DEFAULT_SPEAKER, 'Vivian');
  const job = (speaker) => dub.validateDubJob({
    id: 'x', video: '/v/a.mp4', subtitle: '/v/a.srt', speaker,
  }).speaker;
  // 合法值原样透传，大小写不敏感（按白名单的规范写法归一）
  assert.equal(job('Dylan'), 'Dylan');
  assert.equal(job('serena'), 'Serena');
  assert.equal(job(' SOHEE '), 'Sohee');
  // 白名单外 / 空 / 非字符串一律回默认，不让整条配音任务失败
  for (const value of ['Alex', 'Nobody', '', '   ', null, undefined, 42, {}, ['Serena']]) {
    assert.equal(job(value), 'Vivian', `speaker=${JSON.stringify(value)} 应回默认`);
  }
  assert.equal(dub.normalizeSpeaker('eric'), 'Eric');
  assert.equal(dub.normalizeSpeaker('unknown'), 'Vivian');
});

test('声音克隆纯函数：base 模型文件名、模型模式归一、ModelScope 回退、参考音频参数与校验', () => {
  assert.equal(dub.talkerFileName('Q8_0', 'base'), 'qwen-talker-1.7b-base-Q8_0.gguf');
  assert.equal(dub.talkerFileName('Q4_K_M', 'base'), 'qwen-talker-1.7b-base-Q4_K_M.gguf');
  assert.equal(dub.talkerFileName('Q8_0', 'customvoice'), 'qwen-talker-1.7b-customvoice-Q8_0.gguf');
  assert.equal(dub.normalizeModelMode('base'), 'base');
  assert.equal(dub.normalizeModelMode('customvoice'), 'customvoice');
  assert.equal(dub.normalizeModelMode('unknown'), 'customvoice');
  assert.equal(
    dub.resolveModelDownload(dub.talkerFileName('Q4_K_M', 'base'), 'modelscope'),
    'https://hf-mirror.com/Serveurperso/Qwen3-TTS-GGUF/resolve/main/qwen-talker-1.7b-base-Q4_K_M.gguf',
  );

  const args = dub.buildRefAudioArgs({ input: '/tmp/ref.mp3', outPath: '/tmp/ref_voice.wav' });
  assert.ok(args.includes('-vn'));
  assert.equal(args[args.indexOf('-map') + 1], '0:a:0');
  assert.equal(args[args.indexOf('-t') + 1], String(dub.MAX_REF_AUDIO_SEC));
  assert.equal(args[args.indexOf('-c:a') + 1], 'pcm_s16le');
  assert.equal(args[args.indexOf('-ar') + 1], '24000');
  assert.equal(args[args.indexOf('-ac') + 1], '1');
  assert.ok(args.includes('-n'));
  assert.equal(args[args.indexOf('-progress') + 1], 'pipe:1');
  assert.equal(args[args.length - 1], '/tmp/ref_voice.wav');
  assert.throws(() => dub.buildRefAudioArgs({ input: '', outPath: '/tmp/a.wav' }),
    (err) => err.code === 'FFGUI_DUB_INVALID_JOB');
  assert.throws(() => dub.buildRefAudioArgs({ input: '/tmp/a.mp3', outPath: '' }),
    (err) => err.code === 'FFGUI_DUB_INVALID_JOB');

  const cloneJob = dub.validateDubJob({
    id: 'clone_1',
    video: '/v/a.mp4',
    subtitle: '/v/a.srt',
    voiceMode: 'clone',
    refAudio: '  /r/ref.wav  ',
    refText: `  ${'字'.repeat(600)}  `,
  });
  assert.equal(cloneJob.voiceMode, 'clone');
  assert.equal(cloneJob.refAudio, '/r/ref.wav');
  assert.equal(cloneJob.refText.length, dub.MAX_REF_TEXT_CHARS);

  assert.throws(() => dub.validateDubJob({
    id: 'clone_bad', video: '/v/a.mp4', subtitle: '/v/a.srt', voiceMode: 'magic',
  }), (err) => err.code === 'FFGUI_DUB_INVALID_JOB');
  assert.throws(() => dub.validateDubJob({
    id: 'clone_no_ref', video: '/v/a.mp4', subtitle: '/v/a.srt', voiceMode: 'clone', refAudio: '   ',
  }), (err) => err.code === 'FFGUI_DUB_INVALID_JOB');
});

// ---------- 服务层（vm 加载 + 假引擎 + mock spawn） ----------

// 最小合法 WAV：44 字节 RIFF 头 + 8 个采样（16bit 单声道 24kHz）。
// dataBytes = 0 用来模拟"引擎返回 200 + 合法 RIFF 但没有任何采样"
function wavBytes(dataBytes = 16) {
  const data = Buffer.alloc(dataBytes);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// ffmpeg -i 的 stderr 片段：时长 + 1 条音频流 + 1 条视频流（MP4 的真实形态，
// 流标识带 [0xN] track id）
const PROBE_STDERR = [
  "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'a.mp4':",
  '  Duration: 00:01:10.50, start: 0.000000, bitrate: 1000 kb/s',
  '    Stream #0:0[0x1](und): Video: h264 (High), yuv420p, 1280x720',
  '    Stream #0:1[0x2](und): Audio: aac (LC), 48000 Hz, stereo, fltp',
].join('\n');

// 成品回探：源 1 条音轨 + 配音 1 条 = 2 条音频流（混流自检的期望值）
const OUTPUT_PROBE_STDERR = [
  "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'a_dub.mp4':",
  '  Duration: 00:01:10.50, start: 0.000000, bitrate: 1000 kb/s',
  '    Stream #0:0[0x1](und): Video: h264 (High), yuv420p, 1280x720',
  '    Stream #0:1[0x2](und): Audio: aac (LC), 48000 Hz, stereo, fltp (default)',
  '    Stream #0:2[0x3](zho): Audio: aac (LC), 48000 Hz, stereo, fltp',
].join('\n');

// volumedetect 的 stderr（真实 ffmpeg 的输出形态）；全静音实测报 -91.0 dB
const LEVEL_STDERR = [
  '[Parsed_volumedetect_0 @ 0x1] n_samples: 1152000',
  '[Parsed_volumedetect_0 @ 0x1] mean_volume: -24.9 dB',
  '[Parsed_volumedetect_0 @ 0x1] max_volume: -18.0 dB',
].join('\n');
const SILENT_LEVEL_STDERR = [
  '[Parsed_volumedetect_0 @ 0x1] n_samples: 1152000',
  '[Parsed_volumedetect_0 @ 0x1] mean_volume: -91.0 dB',
  '[Parsed_volumedetect_0 @ 0x1] max_volume: -91.0 dB',
].join('\n');

// ffmpeg 调用形态判别。注意组装命令里也有 -map（[dubout]），不能拿 -map 判混流
function isAssembleCall(record) {
  return record.args.includes('-filter_complex');
}

function isMuxCall(record) {
  return !isAssembleCall(record) && record.args.filter((arg) => arg === '-i').length === 2;
}

// 输入探测：ffmpeg -i <源>，既没有 -progress 也不是音量探测
function isVideoProbe(record) {
  return record.cmd === 'ffmpeg-mock'
    && !record.args.includes('-progress')
    && !record.args.includes('volumedetect');
}

test('流计数：兼容 MP4 track id、MKV 语言标记与纯 WAV，忽略 attached pic 封面', () => {
  const mp4 = dub.countStreams([
    '    Stream #0:0[0x1](und): Video: h264 (High), yuv420p, 1920x1080',
    '    Stream #0:1[0x2](und): Audio: aac (LC), 48000 Hz, stereo, fltp',
    '    Stream #0:2[0x3](eng): Audio: ac3, 48000 Hz, 5.1',
    '    Stream #0:3[0x4](chi): Subtitle: mov_text',
  ].join('\n'));
  assert.deepEqual(mp4, { audioCount: 2, videoCount: 1, subtitleCount: 1 });

  const mkv = dub.countStreams([
    '  Stream #0:0(eng): Video: hevc (Main), yuv420p(tv), 3840x2160, 23.98 fps',
    '  Stream #0:1(jpn): Audio: flac, 48000 Hz, stereo, s16',
  ].join('\n'));
  assert.deepEqual(mkv, { audioCount: 1, videoCount: 1, subtitleCount: 0 });

  // 内嵌封面：mp3 的 attached pic 不应算作视频流
  const mp3 = dub.countStreams([
    '  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp, 192 kb/s',
    '  Stream #0:1: Video: mjpeg (Baseline), yuvj420p(pc), 500x500, 90k tbr (attached pic)',
  ].join('\n'));
  assert.deepEqual(mp3, { audioCount: 1, videoCount: 0, subtitleCount: 0 });
});

function loadService(options = {}) {
  const root = tempDir();
  const userData = path.join(root, 'userData');
  const modelsDir = path.join(userData, 'tts-models');
  fs.mkdirSync(modelsDir, { recursive: true });
  // 假模型文件：存在即可（服务只检查存在与大小）
  const variant = options.variant === undefined ? 'Q8_0' : options.variant;
  if (variant) {
    fs.writeFileSync(path.join(modelsDir, dub.talkerFileName(variant)), 'gguf');
    fs.writeFileSync(path.join(modelsDir, dub.tokenizerFileName(variant)), 'gguf');
  }
  if (options.baseVariant) {
    fs.writeFileSync(path.join(modelsDir, dub.talkerFileName(options.baseVariant, 'base')), 'gguf');
    const tokPath = path.join(modelsDir, dub.tokenizerFileName(options.baseVariant));
    if (!fs.existsSync(tokPath)) fs.writeFileSync(tokPath, 'gguf');
  }
  // 假引擎二进制
  const enginePath = path.join(root, 'tts-server-mock');
  if (options.enginePresent !== false) fs.writeFileSync(enginePath, '');

  const spawned = [];
  const events = [];
  const speechRequests = [];
  const voiceRequests = [];
  const deletedVoices = [];
  const writtenFiles = [];
  const servers = [];
  // 本任务 mock 写出的成品/中间文件（绝对路径），用于区分"源探测"与"成品回探"
  const producedOutputs = new Set();

  const sender = {
    isDestroyed: () => false,
    send: (channel, event) => {
      assert.equal(channel, dub.EVENT_CHANNEL);
      events.push(event);
    },
  };

  // 引擎桩：按 --port 在本机监听，模拟 tts-server 的 /health、/v1/models、
  // /v1/audio/voices 与 /v1/audio/speech
  function startFakeEngine(argv) {
    const portIdx = argv.indexOf('--port');
    const port = Number(argv[portIdx + 1]);
    const modelArg = String(argv[argv.indexOf('--model') + 1] || '');
    const isBase = modelArg.includes('-base-');
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"status":"ok"}');
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'ffgui-dub', object: 'model' }] }));
        return;
      }
      // 说话人表：customvoice 默认回九个名字，base 模型无内置说话人
      if (req.method === 'GET' && req.url === '/v1/audio/voices') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (isBase) {
          res.end(JSON.stringify({ voices: [] }));
          return;
        }
        const names = Array.isArray(options.voices)
          ? options.voices
          : ['serena', 'vivian', 'uncle_fu', 'ryan', 'aiden', 'ono_anna', 'sohee', 'eric', 'dylan'];
        res.end(JSON.stringify({ voices: names.map((name) => ({ name, kind: 'speaker' })) }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/audio/voices') {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          let body = null;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            body = null;
          }
          voiceRequests.push({ body, headers: req.headers, isBase });
          if (typeof options.onRegisterVoice === 'function') {
            options.onRegisterVoice({ body, res, isBase, request: req });
            return;
          }
          if (!isBase) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'voice registration is only valid for base models' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ name: body && body.name, status: 'registered' }));
        });
        return;
      }
      if (req.method === 'DELETE' && req.url && req.url.startsWith('/v1/audio/voices/')) {
        deletedVoices.push(req.url.slice('/v1/audio/voices/'.length));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'deleted' }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/audio/speech') {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          let body = null;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            body = null;
          }
          const index = speechRequests.length + 1;
          speechRequests.push({ body, headers: req.headers });
          if (typeof options.onSpeech === 'function') {
            options.onSpeech({
              index, body, res, wav: wavBytes(), request: req,
            });
            return;
          }
          res.writeHead(200, { 'Content-Type': 'audio/wav' });
          res.end(wavBytes());
        });
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
    servers.push(server);
    openServers.add(server);
    server.listen(port, '127.0.0.1');
    return server;
  }

  // aria2c 桩：真实 aria2 自己写 .partial，这里由用例按 -d/-o 自行落盘。
  // --version 是探测探针，回一段版本号并退出 0。
  function spawnAria2Mock(cmd, args) {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.signals = [];
    child.kill = (signal) => {
      child.killed = true;
      child.signals.push(signal || 'SIGTERM');
      // aria2 收到 SIGTERM 会收尾退出（可能带信号名而非退出码）
      setImmediate(() => child.emit('close', null, signal || 'SIGTERM'));
    };
    const record = { cmd, args, child, killed: false };
    spawned.push(record);

    if (args.includes('--version')) {
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from('aria2 version 1.37.0\nCopyright (C) 2006, 2019 Tatsuhiro Tsujikawa\n'));
        child.emit('close', 0);
      });
      return child;
    }
    const dir = args[args.indexOf('-d') + 1];
    const name = args[args.indexOf('-o') + 1];
    const target = path.join(dir, name);
    setImmediate(() => {
      if (typeof options.onAria2 === 'function') {
        options.onAria2({ record, target, child });
        return;
      }
      fs.writeFileSync(target, 'aria2-body');
      child.emit('close', 0);
    });
    return child;
  }

  function spawnMock(cmd, args) {
    // aria2c 可能是注入的桩名、内置的 bin/aria2/aria2c.exe 或 PATH 上的裸名 aria2c
    if (/^aria2c(-mock)?(\.exe)?$/i.test(path.basename(String(cmd)))) {
      return spawnAria2Mock(cmd, args);
    }
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    let server = null;
    child.kill = () => {
      child.killed = true;
      if (server) {
        try {
          server.close();
        } catch {
          // 已关闭
        }
        openServers.delete(server);
      }
      // 真实子进程被 kill 后 exit 与 close 都会触发；探测只监听 close
      setImmediate(() => {
        child.emit('exit', 0, 'SIGTERM');
        child.emit('close', 0, 'SIGTERM');
      });
    };
    const record = { cmd, args, child, killed: false };
    spawned.push(record);

    if (cmd !== 'ffmpeg-mock') {
      // TTS 引擎：真的监听端口
      server = startFakeEngine(args);
      record.server = server;
      return child;
    }
    const isProbe = !args.includes('-progress');
    if (isProbe) {
      // 配音轨音量探测：ffmpeg -i dub.wav -af volumedetect -f null -
      if (args.includes('volumedetect')) {
        setImmediate(() => {
          child.stderr.emit('data', Buffer.from(
            options.levelStderr !== undefined ? options.levelStderr : LEVEL_STDERR,
          ));
          child.emit('close', 0);
        });
        return child;
      }
      // 成品回探：输入路径是本任务刚写出的输出文件
      const input = path.resolve(String(args[args.indexOf('-i') + 1] || ''));
      const isOutput = producedOutputs.has(input);
      const finishProbe = () => {
        const fallback = isOutput ? OUTPUT_PROBE_STDERR : PROBE_STDERR;
        const custom = isOutput ? options.outputProbeStderr : options.probeStderr;
        child.stderr.emit('data', Buffer.from(custom || fallback));
        // 真实 ffmpeg 在缺输出文件时退出码为 1，stderr 里已含所需信息
        child.emit('close', 1);
      };
      // probeDelayMs：让预检窗口可控，用于并发与预检取消用例
      if (options.probeDelayMs) setTimeout(finishProbe, options.probeDelayMs);
      else setImmediate(finishProbe);
      return child;
    }
    // 组装 / 混流：写出输出文件并补进度
    setImmediate(() => {
      const output = args[args.length - 1];
      if (typeof options.onFfmpeg === 'function') {
        const result = options.onFfmpeg(record);
        if (result && result.skip) {
          child.emit('close', result.code === undefined ? 1 : result.code);
          return;
        }
      }
      try {
        if (path.basename(output) === 'ref_voice.wav') {
          fs.writeFileSync(output, options.refWavBytes || wavBytes(4096));
        } else {
          fs.writeFileSync(output, 'ffmpeg-output');
          producedOutputs.add(path.resolve(output));
        }
      } catch (err) {
        child.stderr.emit('data', Buffer.from(String(err.message)));
        child.emit('close', 1);
        return;
      }
      child.stdout.emit('data', Buffer.from('out_time=00:00:30.000000\nprogress=continue\n'));
      child.stdout.emit('data', Buffer.from('progress=end\n'));
      child.emit('close', 0);
    });
    return child;
  }

  const ctx = {
    require: (name) => {
      if (name === 'electron') {
        return {
          app: {
            isPackaged: false,
            getAppPath: () => repo,
            getPath: () => userData,
            on: () => {},
          },
          ipcMain: { handle: () => {} },
          dialog: {},
          BrowserWindow: { fromWebContents: () => null },
        };
      }
      if (name === './i18n') return require(path.join(repo, 'main', 'i18n.js'));
      if (name === './ffmpeg') return { getFfmpegPath: () => 'ffmpeg-mock' };
      if (name === 'child_process') return { spawn: (cmd, args) => spawnMock(cmd, args) };
      return require(name);
    },
    process,
    console: { log() {}, error() {} },
    module: { exports: {} },
    __dirname: path.join(repo, 'main'),
    Buffer,
    setTimeout,
    clearTimeout,
    setImmediate,
    AbortController,
    URL,
  };
  vm.createContext(ctx);
  vm.runInContext(
    fs.readFileSync(path.join(repo, 'main', 'dub.js'), 'utf8')
    + '\nmodule.exports = { createDubService, parseSubtitleCues };',
    ctx,
  );

  // 记录写盘路径（cue WAV 落盘校验）
  const fsStub = {
    ...fs,
    writeFileSync: (file, data, enc) => {
      writtenFiles.push(file);
      return fs.writeFileSync(file, data, enc);
    },
  };

  const appRoot = options.appPath || repo;
  const serviceOptions = {
    fs: fsStub,
    env: {
      FFGUI_TTS_SERVER: options.enginePresent === false ? path.join(root, 'missing') : enginePath,
      ...(options.env || {}),
    },
    platform: options.platform || 'win32',
    spawn: (cmd, args) => spawnMock(cmd, args),
    http,
    https: options.https || require('https'),
    app: {
      isPackaged: Boolean(options.isPackaged),
      getAppPath: () => appRoot,
      getPath: () => userData,
    },
  };
  // 打包态的内置资源根（resources/），用于验证内置 aria2c 的打包路径
  if (options.resourcesPath) serviceOptions.resourcesPath = options.resourcesPath;
  // aria2c：默认注入 false（视为不可用），避免在装了 aria2c 的机器上真去探测 PATH
  // 而改变既有用例的行为；options.aria2Probe 时才走真实探测分支（配合 env 覆盖）
  if (options.aria2Probe !== true) {
    serviceOptions.aria2 = options.aria2 === undefined ? false : options.aria2;
  }
  const service = ctx.module.exports.createDubService(serviceOptions);

  return {
    root,
    userData,
    modelsDir,
    enginePath,
    service,
    sender,
    events,
    spawned,
    speechRequests,
    voiceRequests,
    deletedVoices,
    writtenFiles,
    servers,
    cleanup: () => service.dispose(),
    types: () => events.map((event) => (event.type === 'phase' ? `phase:${event.phase}` : event.type)),
  };
}

function writeSubtitleFile(dir, cues, ext = 'srt') {
  const lines = [];
  cues.forEach((cue, i) => {
    const fmt = (ms) => {
      const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
      const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
      const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
      const msPart = String(ms % 1000).padStart(3, '0');
      return `${h}:${m}:${s},${msPart}`;
    };
    lines.push(String(i + 1), `${fmt(cue.startMs)} --> ${fmt(cue.endMs)}`, cue.text, '');
  });
  const file = path.join(dir, `sub.${ext}`);
  fs.writeFileSync(file, lines.join('\n'));
  return file;
}

test('配音任务：逐条合成 WAV -> 组装 -> 混流，事件顺序与输出正确', async () => {
  const h = loadService();
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [
    { startMs: 1000, endMs: 2000, text: '第一条' },
    { startMs: 3000, endMs: 4500, text: '第二条' },
    { startMs: 6000, endMs: 7000, text: '第三条' },
  ]);

  const result = await h.service.start(h.sender, {
    id: 'job-1',
    video,
    subtitle,
    language: 'chinese',
    backend: 'auto',
    container: 'mkv',
    variant: 'Q8_0',
  });

  assert.equal(result.cancelled, false);
  assert.equal(result.cues, 3);
  assert.equal(result.output, path.join(dir, 'movie_dub.mkv'));
  assert.ok(fs.existsSync(result.output), '成品应落盘');

  // 合成：三条字幕各一次 POST，body 字段齐全（voice 取默认说话人、seed 固定 0）
  assert.equal(h.speechRequests.length, 3);
  assert.deepEqual(h.speechRequests.map((req) => req.body.input), ['第一条', '第二条', '第三条']);
  for (const req of h.speechRequests) {
    assert.equal(req.body.language, 'chinese');
    assert.equal(req.body.voice, 'Vivian');
    assert.equal(req.body.seed, 0);
    assert.equal(req.body.response_format, 'wav');
    assert.equal(req.headers.accept, 'audio/wav');
  }
  // 三条 cue WAV 都写到了 dub-cache/<jobId>/cue_000N.wav
  const cueFiles = h.writtenFiles.filter((file) => file.endsWith('.wav'));
  assert.equal(cueFiles.length, 3);
  assert.ok(cueFiles.every((file) => file.includes(path.join('dub-cache', 'job-1'))));
  assert.ok(cueFiles[0].endsWith('cue_0001.wav'));

  // 事件：start(total) -> phase synthesize -> 逐条 cue-start/cue-done ->
  // phase assemble -> phase mux -> file-done -> done
  const types = h.types();
  assert.equal(h.events[0].type, 'start');
  assert.equal(h.events[0].total, 3);
  assert.deepEqual(types.filter((type) => type.startsWith('cue-')), [
    'cue-start', 'cue-done', 'cue-start', 'cue-done', 'cue-start', 'cue-done',
  ]);
  assert.equal(types.filter((type) => type === 'phase:synthesize').length, 1);
  assert.equal(types.indexOf('phase:synthesize') < types.indexOf('phase:assemble'), true);
  assert.equal(types.indexOf('phase:assemble') < types.indexOf('phase:mux'), true);
  assert.equal(types[types.length - 1], 'done');
  assert.equal(h.events[h.events.length - 1].output, result.output);
  const fileDone = h.events.find((event) => event.type === 'file-done');
  assert.equal(fileDone.output, result.output);
  const progress = h.events.filter((event) => event.type === 'progress');
  assert.ok(progress.some((event) => event.phase === 'synthesize' && event.percent === 100));
  assert.ok(progress.some((event) => event.phase === 'assemble'));
  assert.ok(progress.some((event) => event.phase === 'mux'));

  // ffmpeg 调用顺序：源探测 -> 组装（3 个 -i）-> 配音轨音量探测 -> 混流
  // （新音轨序号 = 源音频数 1）-> 成品回探
  const ffmpegCalls = h.spawned.filter((record) => record.cmd === 'ffmpeg-mock');
  const isProbeCall = (record) => !record.args.includes('-progress');
  const levelCalls = ffmpegCalls.filter((record) => record.args.includes('volumedetect'));
  assert.equal(levelCalls.length, 1, '组装后必须量一次配音轨峰值');
  assert.equal(levelCalls[0].args[levelCalls[0].args.indexOf('-i') + 1],
    path.join(h.userData, 'dub-cache', 'job-1', 'dub.wav'));
  const probes = ffmpegCalls.filter((record) => isProbeCall(record) && !record.args.includes('volumedetect'));
  assert.deepEqual(
    probes.map((record) => path.resolve(String(record.args[record.args.indexOf('-i') + 1]))),
    [path.resolve(video), path.resolve(result.output)],
    '先探源视频，混流后再探一次成品',
  );
  const assemble = ffmpegCalls.find(isAssembleCall).args;
  assert.equal(assemble.filter((arg) => arg === '-i').length, 3);
  const mux = ffmpegCalls.find(isMuxCall).args;
  assert.equal(mux[mux.indexOf('-c:a:1') + 1], 'aac');
  assert.ok(mux.includes('language=zh'));
  assert.equal(mux[mux.indexOf('-c:s') + 1], 'copy');
  // 配音轨必须被设为默认音轨（源音轨的 default 摘掉），否则播放器放原声
  assert.equal(mux[mux.indexOf('-disposition:a:0') + 1], '0');
  assert.equal(mux[mux.indexOf('-disposition:a:1') + 1], 'default');
  assert.equal(mux[mux.length - 1], result.output);

  // 缓存目录用完即清
  assert.equal(fs.existsSync(path.join(h.userData, 'dub-cache', 'job-1')), false);
  h.cleanup();
});

test('配音任务：指定的说话人透传到每条合成请求，非法值回默认', async () => {
  const h = loadService();
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [
    { startMs: 0, endMs: 1000, text: 'A' },
    { startMs: 2000, endMs: 3000, text: 'B' },
  ]);

  await h.service.start(h.sender, { id: 'job-speaker', video, subtitle, speaker: 'Sohee' });
  assert.equal(h.speechRequests.length, 2);
  for (const req of h.speechRequests) {
    assert.equal(req.body.voice, 'Sohee', 'voice 必须逐条带上所选说话人');
    assert.equal(req.body.seed, 0);
  }

  // 白名单外的说话人不报错，回默认第一个继续配音
  h.speechRequests.length = 0;
  await h.service.start(h.sender, { id: 'job-speaker-2', video, subtitle, speaker: 'Nobody' });
  assert.equal(h.speechRequests.length, 2);
  for (const req of h.speechRequests) assert.equal(req.body.voice, 'Vivian');
  h.cleanup();
});

test('配音任务：取消时中断合成、清理缓存、不发完成事件', async () => {
  let started = null;
  const h = loadService({
    onSpeech: ({ index, res }) => {
      if (index === 1) {
        res.writeHead(200, { 'Content-Type': 'audio/wav' });
        res.end(wavBytes());
        return;
      }
      // 第二条起挂住，等取消把它打断
      started = { index, res };
    },
  });
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [
    { startMs: 0, endMs: 1000, text: 'A' },
    { startMs: 2000, endMs: 3000, text: 'B' },
    { startMs: 4000, endMs: 5000, text: 'C' },
  ]);

  const running = h.service.start(h.sender, { id: 'job-cancel', video, subtitle });
  // 等到第二条开始合成再取消
  const deadline = Date.now() + 10000;
  while (!started && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(started, '第二条应已开始请求');
  assert.equal(h.service.cancel('job-cancel'), true);
  // 不存在的 jobId 取消返回 false
  assert.equal(h.service.cancel('other-job'), false);

  const result = await running;
  assert.equal(result.cancelled, true);
  assert.equal(result.output, null);
  assert.ok(h.speechRequests.length <= 2, '取消后不应继续请求后续字幕');
  assert.equal(h.speechRequests.length, 2);
  // 没有 file-done / file-error，只有 done(cancelled)
  assert.equal(h.events.some((event) => event.type === 'file-done'), false);
  assert.equal(h.events.some((event) => event.type === 'file-error'), false);
  const done = h.events[h.events.length - 1];
  assert.equal(done.type, 'done');
  assert.equal(done.cancelled, true);
  // 缓存清理，且没有留下输出文件
  assert.equal(fs.existsSync(path.join(h.userData, 'dub-cache', 'job-cancel')), false);
  assert.equal(fs.existsSync(path.join(dir, 'movie_dub.mp4')), false);
  h.cleanup();
});

test('配音任务：单任务锁，并发提交报 FFGUI_DUB_BUSY', async () => {
  const h = loadService({
    onSpeech: ({ res }) => {
      // 挂住第一条，让任务保持运行
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'audio/wav' });
          res.end(wavBytes());
        }
      }, 500);
    },
  });
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);

  const first = h.service.start(h.sender, { id: 'job-a', video, subtitle });
  const deadline = Date.now() + 10000;
  while (h.speechRequests.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await assert.rejects(
    () => h.service.start(h.sender, { id: 'job-b', video, subtitle }),
    (err) => err.code === 'FFGUI_DUB_BUSY',
  );
  h.service.cancel('job-a');
  await first;
  h.cleanup();
});

test('配音任务：预检未完成时第二个 start 报 FFGUI_DUB_BUSY', async () => {
  // 探测延迟 300ms：第一个任务停在预检窗口里（尚未发 start、尚未启动引擎）
  const h = loadService({ probeDelayMs: 300 });
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);

  const first = h.service.start(h.sender, { id: 'job-pre-a', video, subtitle });
  const deadline = Date.now() + 5000;
  while (!h.spawned.some(isVideoProbe) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(h.spawned.some(isVideoProbe), '第一个任务应已进入探测预检');
  assert.equal(h.events.some((event) => event.type === 'start'), false);
  // 预检阶段也算运行中：taskgate / 关闭窗口询问时不能误判空闲
  assert.equal(h.service.isRunning(), true);

  await assert.rejects(
    () => h.service.start(h.sender, { id: 'job-pre-b', video, subtitle }),
    (err) => err.code === 'FFGUI_DUB_BUSY',
  );

  // 第二个任务不能覆盖槽位：第一个照常跑完，且只启动一个引擎
  const result = await first;
  assert.equal(result.cancelled, false);
  assert.equal(result.cues, 1);
  assert.ok(fs.existsSync(result.output));
  assert.equal(h.spawned.filter((record) => record.cmd !== 'ffmpeg-mock').length, 1);
  assert.equal(h.service.isRunning(), false);
  h.cleanup();
});

test('配音任务：预检阶段取消不启动引擎/合成，活动任务最终释放', async () => {
  // 探测挂起期间取消：探测子进程被 kill，任务以 cancelled 收尾，不进入下一阶段
  const h = loadService({ probeDelayMs: 500 });
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);

  const running = h.service.start(h.sender, { id: 'job-pre-cancel', video, subtitle });
  const deadline = Date.now() + 5000;
  while (!h.spawned.some(isVideoProbe) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(h.spawned.some(isVideoProbe), '任务应已进入探测预检');

  assert.equal(h.service.cancel('job-pre-cancel'), true);
  const result = await running;
  assert.equal(result.cancelled, true);
  assert.equal(result.output, null);
  assert.equal(result.cues, 0);

  // 探测子进程被中止；引擎、合成、ffmpeg 执行都没有发生
  assert.equal(h.spawned.find(isVideoProbe).child.killed, true);
  assert.equal(h.spawned.filter((record) => record.cmd !== 'ffmpeg-mock').length, 0);
  assert.equal(h.speechRequests.length, 0);
  assert.equal(h.spawned.filter((record) => record.args.includes('-progress')).length, 0);
  assert.equal(h.events.some((event) => event.type === 'start'), false);
  assert.equal(h.events.some((event) => event.type === 'phase'), false);
  // 仍以 done(cancelled) 收尾，与运行期取消一致
  const done = h.events.filter((event) => event.type === 'done');
  assert.equal(done.length, 1);
  assert.equal(done[0].cancelled, true);
  assert.equal(h.service.isRunning(), false);

  // 槽位已释放：新任务可以立刻提交并正常完成
  const again = await h.service.start(h.sender, { id: 'job-pre-after', video, subtitle });
  assert.equal(again.cancelled, false);
  assert.ok(fs.existsSync(again.output));
  h.cleanup();
});

test('配音任务：引擎缺失时报 FFGUI_DUB_NO_ENGINE，模型缺失时报 FFGUI_DUB_NO_MODEL', async () => {
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);

  const noEngine = loadService({ enginePresent: false });
  const res1 = await noEngine.service.start(noEngine.sender, { id: 'job-x', video, subtitle });
  assert.equal(res1.error.code, 'FFGUI_DUB_NO_ENGINE');
  assert.equal(noEngine.events.some((event) => event.type === 'file-error'), true);
  noEngine.cleanup();

  const noModel = loadService({ variant: null });
  const res2 = await noModel.service.start(noModel.sender, { id: 'job-y', video, subtitle });
  assert.equal(res2.error.code, 'FFGUI_DUB_NO_MODEL');
  noModel.cleanup();
});

test('配音任务：视频无法探测时长时报错，不启动引擎', async () => {
  const h = loadService({ probeStderr: 'Input #0, mov, from \'a.mp4\':\n  Stream #0:0: Video: h264\n' });
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);
  await assert.rejects(
    () => h.service.start(h.sender, { id: 'job-z', video, subtitle }),
    (err) => err.code === 'FFGUI_DUB_VIDEO',
  );
  // 预检失败也必须释放活动任务槽位
  assert.equal(h.service.isRunning(), false);
  assert.equal(h.spawned.filter((record) => record.cmd !== 'ffmpeg-mock').length, 0);
  h.cleanup();
});

test('配音任务：引擎返回空音频时在第几条就报错，不继续组装与混流', async () => {
  const h = loadService({
    onSpeech: ({ index, res }) => {
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      // 第二条：合法 RIFF 头但 data 段为 0；其余正常
      res.end(index === 2 ? wavBytes(0) : wavBytes());
    },
  });
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [
    { startMs: 0, endMs: 1000, text: 'A' },
    { startMs: 2000, endMs: 3000, text: 'B' },
    { startMs: 4000, endMs: 5000, text: 'C' },
  ]);

  const result = await h.service.start(h.sender, { id: 'job-empty', video, subtitle });
  assert.equal(result.output, null);
  assert.equal(result.error.code, 'FFGUI_DUB_SYNTH');
  // 错误可读：指出是第 2 条、且说明音频为空
  assert.match(result.error.message, /2/);
  assert.ok(result.error.message.includes(ZH_DUB.errAudioEmpty));
  // 第三条不再请求，也不进入组装/混流
  assert.equal(h.speechRequests.length, 2);
  assert.equal(h.spawned.filter((record) => record.args.includes('-filter_complex')).length, 0);
  assert.equal(h.spawned.filter(isMuxCall).length, 0);
  assert.equal(fs.existsSync(path.join(dir, 'movie_dub.mp4')), false);
  h.cleanup();
});

test('配音任务：组装出的音轨整条静音时报 FFGUI_DUB_SILENT，不交无声成品', async () => {
  const h = loadService({ levelStderr: SILENT_LEVEL_STDERR });
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);

  const result = await h.service.start(h.sender, { id: 'job-silent', video, subtitle });
  assert.equal(result.output, null);
  assert.equal(result.error.code, 'FFGUI_DUB_SILENT');
  assert.equal(result.error.message, ZH_DUB.errSilentTrack);
  // 静音在组装后就被拦下，混流一次都不该发生
  assert.equal(h.spawned.filter(isMuxCall).length, 0);
  assert.equal(fs.existsSync(path.join(dir, 'movie_dub.mp4')), false);
  assert.equal(h.events.some((event) => event.type === 'file-done'), false);
  const errorEvent = h.events.find((event) => event.type === 'file-error');
  assert.equal(errorEvent.error.code, 'FFGUI_DUB_SILENT');
  assert.equal(errorEvent.error.params.maxDb, '-91');
  h.cleanup();
});

test('配音任务：成品回探发现音轨数不对时报 FFGUI_DUB_MUX 并删掉成品', async () => {
  // 混流"成功"但成品里只有源音轨（没有配音）——历史上就是这样静默交付的
  const h = loadService({ outputProbeStderr: PROBE_STDERR });
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);

  const result = await h.service.start(h.sender, { id: 'job-nodub', video, subtitle });
  assert.equal(result.output, null);
  assert.equal(result.error.code, 'FFGUI_DUB_MUX');
  // 错误可读：说明应有几条、实际几条
  assert.ok(result.error.message.includes(
    ZH_DUB.errOutputNoDubTrack.replace('{{expected}}', '2').replace('{{actual}}', '1'),
  ));
  assert.deepEqual({ ...result.error.params }, { expected: 2, actual: 1, path: path.join(dir, 'movie_dub.mp4') });
  assert.equal(fs.existsSync(path.join(dir, 'movie_dub.mp4')), false, '不合格的成品必须删掉');
  assert.equal(h.events.some((event) => event.type === 'file-done'), false);
  h.cleanup();
});

test('配音任务：没有音轨的源视频混流后音轨数为 1 也算通过自检', async () => {
  // 源无音轨：期望成品音轨数 = 0 + 1 = 1
  const h = loadService({
    probeStderr: [
      "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'a.mp4':",
      '  Duration: 00:01:10.50, start: 0.000000, bitrate: 1000 kb/s',
      '    Stream #0:0[0x1](und): Video: h264 (High), yuv420p, 1280x720',
    ].join('\n'),
    outputProbeStderr: [
      "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'a_dub.mp4':",
      '  Duration: 00:01:10.50, start: 0.000000, bitrate: 1000 kb/s',
      '    Stream #0:0[0x1](und): Video: h264 (High), yuv420p, 1280x720',
      '    Stream #0:1[0x2](zho): Audio: aac (LC), 48000 Hz, stereo, fltp (default)',
    ].join('\n'),
  });
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);

  const result = await h.service.start(h.sender, { id: 'job-noaudio', video, subtitle });
  assert.equal(result.error, undefined);
  assert.equal(result.output, path.join(dir, 'movie_dub.mp4'));
  const mux = h.spawned.find(isMuxCall).args;
  // 源无音轨时配音是第 0 条，直接设为默认，不该出现摘自己 default 的 0
  assert.equal(mux[mux.indexOf('-disposition:a:0') + 1], 'default');
  h.cleanup();
});

test('配音任务：混音模式只输出一条音轨，混流命令含 volume/amix，回探期望 1 条', async () => {
  // 混音模式的成品回探结果：画面 + 唯一一条音轨
  const h = loadService({
    outputProbeStderr: [
      "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'a_dub.mp4':",
      '  Duration: 00:01:10.50, start: 0.000000, bitrate: 1000 kb/s',
      '    Stream #0:0[0x1](und): Video: h264 (High), yuv420p, 1280x720',
      '    Stream #0:1[0x2](zho): Audio: aac (LC), 48000 Hz, stereo, fltp (default)',
    ].join('\n'),
  });
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);

  const result = await h.service.start(h.sender, {
    id: 'job-mix', video, subtitle, language: 'chinese', container: 'mp4', mix: true, mixVolumeDb: -6,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.output, path.join(dir, 'movie_dub.mp4'));

  // 混音命令含 -filter_complex，isMuxCall（2 个 -i 且无滤镜）不适用，按输出路径定位
  const muxArgs = h.spawned
    .filter((record) => record.cmd === 'ffmpeg-mock')
    .map((record) => record.args)
    .find((args) => args[args.length - 1] === result.output);
  assert.ok(muxArgs, '必须执行混流');
  const filter = muxArgs[muxArgs.indexOf('-filter_complex') + 1];
  assert.ok(filter.includes('[1:a]volume=-6dB[dub]'), filter);
  assert.ok(filter.includes('[0:a:0][dub]amix=inputs=2:duration=longest:normalize=0[mixout]'), filter);
  assert.equal(muxArgs[muxArgs.indexOf('-ac') + 1], '2');
  assert.equal(muxArgs.filter((arg) => arg === '-c:a').length, 1);
  assert.ok(!muxArgs.includes('1:a:0'), '混音分支不该再单独 map 配音轨');
  assert.equal(muxArgs[muxArgs.indexOf('-disposition:a:0') + 1], 'default');
  // 混音成品同样过了自检（期望 1 条音轨）
  assert.equal(h.events.some((event) => event.type === 'file-done'), true);
  assert.equal(h.events.filter((event) => event.type === 'phase' && event.phase === 'mux').length, 1);
  h.cleanup();
});

test('配音任务：混音后成品里源音轨仍单独存在时回探报 FFGUI_DUB_MUX', async () => {
  // 混流"成功"但成品留了两条音轨（混音根本没生效）——不能当成功交付
  const h = loadService({ outputProbeStderr: OUTPUT_PROBE_STDERR });
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);

  const result = await h.service.start(h.sender, { id: 'job-mix-bad', video, subtitle, mix: true });
  assert.equal(result.output, null);
  assert.equal(result.error.code, 'FFGUI_DUB_MUX');
  assert.ok(result.error.message.includes(
    ZH_DUB.errOutputNoDubTrack.replace('{{expected}}', '1').replace('{{actual}}', '2'),
  ));
  assert.deepEqual({ ...result.error.params },
    { expected: 1, actual: 2, path: path.join(dir, 'movie_dub.mp4') });
  assert.equal(fs.existsSync(path.join(dir, 'movie_dub.mp4')), false, '不合格的成品必须删掉');
  assert.equal(h.events.some((event) => event.type === 'file-done'), false);
  h.cleanup();
});

test('状态：引擎缺失 / 无模型 / 正常三种 state', async () => {
  const missing = loadService({ enginePresent: false });
  const missStatus = await missing.service.status();
  assert.equal(missStatus.state, 'missing-engine');
  assert.equal(missStatus.engine.present, false);
  assert.equal(missStatus.downloading, null);
  assert.equal(missStatus.languages.length, 11);
  // vm 里造出来的数组与宿主数组原型不同，展开后再比
  assert.deepEqual([...missStatus.speakers], dub.DEFAULT_SPEAKERS);
  missing.cleanup();

  const noModel = loadService({ variant: null });
  const noModelStatus = await noModel.service.status();
  assert.equal(noModelStatus.state, 'no-model');
  assert.equal(noModelStatus.models.variant, undefined);
  assert.equal(noModelStatus.models.talker.present, false);
  noModel.cleanup();

  const ok = loadService({ variant: 'Q4_K_M' });
  const okStatus = await ok.service.status();
  assert.equal(okStatus.state, 'ok');
  assert.equal(okStatus.engine.present, true);
  assert.equal(okStatus.engine.running, false);
  assert.equal(okStatus.models.variant, 'Q4_K_M');
  assert.equal(okStatus.models.talker.present, true);
  assert.ok(okStatus.models.talker.bytes > 0);
  assert.equal(okStatus.models.tokenizer.present, true);
  ok.cleanup();
});

test('状态：引擎就绪后说话人以 /v1/audio/voices 实测为准，归一同步放行', async () => {
  // 假引擎报一份静态白名单里没有的名字（模拟上游增删/改名说话人）
  const h = loadService({ voices: ['wade', 'serena', 'vivian'] });
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);

  // 首个任务：任务归一发生在引擎启动前，仍走静态白名单（Vivian）；
  // 引擎就绪后会顺手拉取一次说话人表供后续使用
  const first = await h.service.start(h.sender, { id: 'job-spk-1', video, subtitle, speaker: 'Vivian' });
  assert.equal(first.cancelled, false);
  assert.equal(h.speechRequests.length, 1);
  assert.equal(h.speechRequests[0].body.voice, 'Vivian');

  // 引擎就绪后 status().speakers 用实测名单（原样返回引擎给的名字）
  const st = await h.service.status();
  assert.equal(st.engine.running, true);
  assert.deepEqual([...st.speakers], ['wade', 'serena', 'vivian']);

  // 实测名单里的新名字（静态白名单外）在后续任务里放行，不再被回默认；
  // 静态内的名字仍按界面显示写法归一（行为与旧版一致）
  const second = await h.service.start(h.sender, { id: 'job-spk-2', video, subtitle, speaker: 'Wade' });
  assert.equal(second.cancelled, false);
  assert.equal(h.speechRequests.length, 2);
  assert.equal(h.speechRequests[1].body.voice, 'wade');
  const third = await h.service.start(h.sender, { id: 'job-spk-3', video, subtitle, speaker: 'SERENA' });
  assert.equal(third.cancelled, false);
  assert.equal(h.speechRequests[2].body.voice, 'Serena');

  h.cleanup();
});

test('解析字幕文件：返回 cues 与整体时长', async () => {
  const h = loadService();
  const dir = tempDir();
  const subtitle = writeSubtitleFile(dir, [
    { startMs: 0, endMs: 1500, text: 'A' },
    { startMs: 2000, endMs: 4200, text: 'B' },
  ]);
  const parsed = await h.service.parseSubtitleFile(subtitle);
  assert.equal(parsed.cues.length, 2);
  assert.equal(parsed.durationMs, 4200);
  // 不支持的扩展名直接抛错
  const bad = path.join(dir, 'sub.txt');
  fs.writeFileSync(bad, 'x');
  await assert.rejects(() => h.service.parseSubtitleFile(bad),
    (err) => err.code === 'FFGUI_DUB_SUBTITLE_FORMAT');
  h.cleanup();
});

test('引擎常驻：后端变化时重启，dispose 后回收', async () => {
  const h = loadService();
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);

  await h.service.start(h.sender, { id: 'job-backend-1', video, subtitle, backend: 'cpu' });
  const engineCalls = h.spawned.filter((record) => record.cmd !== 'ffmpeg-mock');
  assert.equal(engineCalls.length, 1);
  assert.equal(engineCalls[0].args[engineCalls[0].args.indexOf('--host') + 1], '127.0.0.1');
  assert.ok(Number(engineCalls[0].args[engineCalls[0].args.indexOf('--port') + 1]) > 0);
  assert.ok(engineCalls[0].args.includes('--alias'));
  assert.equal(engineCalls[0].args[engineCalls[0].args.indexOf('--alias') + 1], 'ffgui-dub');
  // 模型路径与 tokenizer 都传了
  const modelArg = engineCalls[0].args[engineCalls[0].args.indexOf('--model') + 1];
  const codecArg = engineCalls[0].args[engineCalls[0].args.indexOf('--codec') + 1];
  assert.ok(modelArg.endsWith('qwen-talker-1.7b-customvoice-Q8_0.gguf'));
  assert.ok(codecArg.endsWith('qwen-tokenizer-12hz-Q8_0.gguf'));

  const status = await h.service.status();
  assert.equal(status.engine.running, true);
  assert.equal(status.engine.backend, 'cpu');
  assert.equal(status.engine.version, 'ffgui-dub');

  // 同一后端复用常驻进程
  await h.service.start(h.sender, { id: 'job-backend-2', video, subtitle, backend: 'cpu' });
  assert.equal(h.spawned.filter((record) => record.cmd !== 'ffmpeg-mock').length, 1);

  // 换后端 -> 杀掉旧进程重新拉起
  await h.service.start(h.sender, { id: 'job-backend-3', video, subtitle, backend: 'vulkan' });
  const engineCalls2 = h.spawned.filter((record) => record.cmd !== 'ffmpeg-mock');
  assert.equal(engineCalls2.length, 2);
  assert.equal(engineCalls2[0].killed, false);
  assert.equal(engineCalls2[0].child.killed, true);

  h.service.dispose();
  const afterDispose = await h.service.status();
  assert.equal(afterDispose.engine.running, false);
});

// ---------- 模型下载（注入假 https，不真下载） ----------

// 假 https.get：handler 收到 (url, options, cb)，自行决定返回什么响应流
function fakeHttps(handler) {
  return {
    get: (url, opts, cb) => {
      const req = new EventEmitter();
      req.destroy = () => {};
      setImmediate(() => handler(url, opts, cb));
      return req;
    },
  };
}

function fakeResponse({ statusCode = 200, headers = {}, chunks = [] }) {
  const stream = Readable.from(chunks);
  stream.statusCode = statusCode;
  stream.headers = headers;
  return stream;
}

test('模型下载：跟随 302、按 content-length 报进度、.partial 改名', async () => {
  const urls = [];
  const body = Buffer.from('0123456789abcdef');
  const httpsStub = fakeHttps((url, opts, cb) => {
    urls.push({ url, accept: opts.headers.Accept });
    if (url.includes('resolve/main/') && !url.includes('cdn.example.com')) {
      // 主站先 302 到 CDN（HF 的真实行为）
      cb(fakeResponse({ statusCode: 302, headers: { location: 'https://cdn.example.com/file?sig=1' } }));
      return;
    }
    cb(fakeResponse({ statusCode: 200, headers: { 'content-length': String(body.length) }, chunks: [body] }));
  });
  const h = loadService({ variant: null, https: httpsStub });

  const result = await h.service.download(h.sender, 'Q8_0', 'hfmirror');
  assert.equal(result.cancelled, false);
  assert.equal(result.variant, 'Q8_0');
  // result.files 来自 vm 沙箱，展开成当前 realm 的数组再比较
  assert.deepEqual([...result.files], [dub.talkerFileName('Q8_0'), dub.tokenizerFileName('Q8_0')]);

  // 主站地址用 hf-mirror 主机，302 后跟到 CDN
  assert.equal(urls.length, 4);
  assert.ok(urls[0].url.startsWith(`https://hf-mirror.com/Serveurperso/Qwen3-TTS-GGUF/resolve/main/${result.files[0]}`));
  assert.ok(urls[1].url.startsWith('https://cdn.example.com/'));
  assert.ok(urls[2].url.endsWith(dub.tokenizerFileName('Q8_0')));
  assert.equal(urls[0].accept, 'application/octet-stream');

  // 两个模型都落到 tts-models/，且没有 .partial 残留
  for (const file of result.files) {
    const target = path.join(h.modelsDir, file);
    assert.ok(fs.existsSync(target), `${file} 应已下载`);
    assert.equal(fs.readFileSync(target).toString(), body.toString());
    assert.equal(fs.existsSync(`${target}${'.ffgui-partial'}`), false);
  }
  // 事件：每个文件 start -> progress -> done
  assert.deepEqual(h.events.map((event) => event.type), [
    'download-start', 'download-progress', 'download-done',
    'download-start', 'download-progress', 'download-done',
  ]);
  const progress = h.events.find((event) => event.type === 'download-progress');
  assert.equal(progress.file, result.files[0]);
  assert.equal(progress.receivedBytes, body.length);
  assert.equal(progress.totalBytes, body.length);

  // 下载完状态从 no-model 变成 ok
  const status = await h.service.status();
  assert.equal(status.state, 'ok');
  assert.equal(status.models.variant, 'Q8_0');
  assert.equal(status.downloading, null);
  h.cleanup();
});

test('模型下载：ModelScope 源走镜像仓库 master 路径，302 后跟到 CDN', async () => {
  const urls = [];
  const body = Buffer.from('modelscope-body');
  const httpsStub = fakeHttps((url, opts, cb) => {
    urls.push({ url, accept: opts.headers.Accept });
    if (/resolve\/(main|master)\//.test(url) && !url.includes('cdn.example.com')) {
      // ModelScope 也是 302 到自家 CDN
      cb(fakeResponse({ statusCode: 302, headers: { location: 'https://cdn.example.com/ms?sig=1' } }));
      return;
    }
    cb(fakeResponse({ statusCode: 200, headers: { 'content-length': String(body.length) }, chunks: [body] }));
  });
  const h = loadService({ variant: null, https: httpsStub });

  const result = await h.service.download(h.sender, 'Q8_0', 'modelscope');
  assert.equal(result.cancelled, false);
  assert.equal(urls.length, 4);
  // Q8_0 在 ModelScope 上有：主站用镜像仓库地址，302 后跟到 CDN
  assert.equal(
    urls[0].url.split('?')[0],
    `https://modelscope.cn/models/leletxh/Qwen3-TTS-GGUF/resolve/master/${result.files[0]}`,
  );
  assert.ok(urls[1].url.startsWith('https://cdn.example.com/'));
  assert.equal(
    urls[2].url.split('?')[0],
    `https://modelscope.cn/models/leletxh/Qwen3-TTS-GGUF/resolve/master/${result.files[1]}`,
  );
  // download-start 事件里带的就是实际使用的源与地址
  const start = h.events.find((event) => event.type === 'download-start');
  assert.equal(start.mirror, 'modelscope');
  assert.ok(start.url.startsWith('https://modelscope.cn/models/leletxh/'));
  for (const file of result.files) {
    assert.equal(fs.readFileSync(path.join(h.modelsDir, file)).toString(), body.toString());
  }
  h.cleanup();
});

test('模型下载：ModelScope 缺 Q4_K_M，两个文件都回退 hf-mirror', async () => {
  const urls = [];
  const body = Buffer.from('fallback-body');
  const httpsStub = fakeHttps((url, opts, cb) => {
    urls.push(url);
    cb(fakeResponse({ statusCode: 200, headers: { 'content-length': String(body.length) }, chunks: [body] }));
  });
  const h = loadService({ variant: null, https: httpsStub });

  const result = await h.service.download(h.sender, 'Q4_K_M', 'modelscope');
  assert.equal(result.cancelled, false);
  assert.deepEqual([...result.files], [
    dub.talkerFileName('Q4_K_M'),
    dub.tokenizerFileName('Q4_K_M'),
  ]);
  assert.equal(urls.length, 2);
  for (const url of urls) {
    assert.ok(url.startsWith('https://hf-mirror.com/Serveurperso/Qwen3-TTS-GGUF/resolve/main/'));
  }
  const status = await h.service.status();
  assert.equal(status.state, 'ok');
  assert.equal(status.models.variant, 'Q4_K_M');
  h.cleanup();
});

test('模型下载：取消后中断、删掉半成品、不留模型文件', async () => {
  // 返回一个只吐一块数据、永不结束的响应流
  const httpsStub = fakeHttps((url, opts, cb) => {
    const stream = new Readable({ read() {} });
    stream.statusCode = 200;
    stream.headers = { 'content-length': '1000000' };
    stream.push(Buffer.alloc(1024));
    cb(stream);
  });
  const h = loadService({ variant: null, https: httpsStub });

  const running = h.service.download(h.sender, 'Q4_K_M', 'official');
  const deadline = Date.now() + 10000;
  while (!h.events.some((event) => event.type === 'download-progress') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(h.events.some((event) => event.type === 'download-progress'), '应已开始下载');
  assert.equal(h.events.find((event) => event.type === 'download-progress').totalBytes, 1000000);
  // 无下载时 cancelDownload 返回 false
  assert.equal(h.service.cancelDownload(), true);

  const result = await running;
  assert.equal(result.cancelled, true);
  assert.deepEqual([...result.files], []);
  assert.equal(fs.existsSync(path.join(h.modelsDir, dub.talkerFileName('Q4_K_M'))), false);
  assert.equal(fs.existsSync(
    path.join(h.modelsDir, `${dub.talkerFileName('Q4_K_M')}.ffgui-partial`),
  ), false, '取消后半成品必须删除');
  // 没有 download-done，状态里 downloading 归零
  assert.equal(h.events.some((event) => event.type === 'download-done'), false);
  const status = await h.service.status();
  assert.equal(status.downloading, null);
  assert.equal(status.state, 'no-model');
  assert.equal(h.service.cancelDownload(), false);
  h.cleanup();
});

test('模型下载：下载中 isBusy 为真、isRunning 为假，cancelActive 会取消下载', async () => {
  // 返回一个只吐一块数据、永不结束的响应流，保持下载任务处于进行中
  const httpsStub = fakeHttps((url, opts, cb) => {
    const stream = new Readable({ read() {} });
    stream.statusCode = 200;
    stream.headers = { 'content-length': '1000000' };
    stream.push(Buffer.alloc(1024));
    cb(stream);
  });
  const h = loadService({ variant: null, https: httpsStub });
  assert.equal(h.service.isBusy(), false);
  assert.equal(h.service.isRunning(), false);

  const running = h.service.download(h.sender, 'Q4_K_M', 'official');
  const deadline = Date.now() + 10000;
  while (!h.events.some((event) => event.type === 'download-progress') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(h.events.some((event) => event.type === 'download-progress'), '应已开始下载');
  // isRunning 保持原有语义“仅有配音任务”，下载由 isBusy 覆盖
  assert.equal(h.service.isRunning(), false);
  assert.equal(h.service.isBusy(), true, '下载中 taskgate 必须看到忙碌');

  // 关闭窗口走 cancelActive：应同时覆盖模型下载（转调 cancelDownload）
  assert.equal(h.service.cancelActive(), true);
  const result = await running;
  assert.equal(result.cancelled, true);
  assert.equal(h.service.isBusy(), false, '下载收尾后释放忙碌状态');
  assert.equal(h.service.isRunning(), false);
  assert.equal(h.service.cancelDownload(), false, '取消已落地，重复取消返回 false');
  h.cleanup();
});

test('模型下载：HTTP 错误码抛错并清理半成品', async () => {
  const httpsStub = fakeHttps((url, opts, cb) => {
    cb(fakeResponse({ statusCode: 503, headers: {} }));
  });
  const h = loadService({ variant: null, https: httpsStub });
  await assert.rejects(
    () => h.service.download(h.sender, 'Q8_0', 'official'),
    (err) => err.code === 'FFGUI_DUB_DOWNLOAD',
  );
  assert.equal(h.events.some((event) => event.type === 'download-error'), true);
  assert.equal(fs.readdirSync(h.modelsDir).length, 0, '不应留下任何文件');
  h.cleanup();
});

test('模型下载：下载中不允许并发下载或开始配音任务', async () => {
  const httpsStub = fakeHttps((url, opts, cb) => {
    const stream = new Readable({ read() {} });
    stream.statusCode = 200;
    stream.headers = { 'content-length': '1000000' };
    stream.push(Buffer.alloc(1024));
    cb(stream);
  });
  const h = loadService({ variant: null, https: httpsStub });
  const running = h.service.download(h.sender, 'Q8_0', 'official');
  const deadline = Date.now() + 10000;
  while (!h.events.some((event) => event.type === 'download-progress') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await assert.rejects(
    () => h.service.download(h.sender, 'Q4_K_M', 'official'),
    (err) => err.code === 'FFGUI_DUB_BUSY',
  );
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  fs.writeFileSync(video, 'video');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);
  await assert.rejects(
    () => h.service.start(h.sender, { id: 'job-while-download', video, subtitle }),
    (err) => err.code === 'FFGUI_DUB_BUSY',
  );
  h.service.cancelDownload();
  const result = await running;
  assert.equal(result.cancelled, true);
  h.cleanup();
});

// ---------- 模型下载（注入假 aria2c，不真下载） ----------

test('模型下载：aria2c 可用时走 aria2（-c 续传参数、readout 进度、成功后改名）', async () => {
  const calls = [];
  let httpsCalls = 0;
  const httpsStub = fakeHttps(() => {
    httpsCalls += 1;
  });
  const h = loadService({
    variant: null,
    aria2: { path: 'aria2c-mock' },
    https: httpsStub,
    onAria2: ({ record, target, child }) => {
      calls.push(record);
      // 真实 aria2 会自己落盘 .partial
      fs.writeFileSync(target, 'aria2-body');
      child.stdout.emit('data', Buffer.from('[#1 SIZE:4MiB/8MiB(50%) CN:4 DL:5MiB ETA:2s]\r'));
      child.stdout.emit('data', Buffer.from('[#1 SIZE:8MiB/8MiB(100%) CN:4 DL:5MiB]\r\n'));
      child.emit('close', 0);
    },
  });

  const result = await h.service.download(h.sender, 'Q8_0', 'official');
  assert.equal(result.cancelled, false);
  assert.deepEqual([...result.files], [dub.talkerFileName('Q8_0'), dub.tokenizerFileName('Q8_0')]);
  // 一次下载内不切换实现：aria2 可用时完全不碰 https
  assert.equal(httpsCalls, 0, 'aria2 可用时不应回退 https');

  // 两个文件各一次 aria2c，参数按断点续传配置
  assert.equal(calls.length, 2);
  const talkerArgs = calls[0].args;
  assert.equal(calls[0].cmd, 'aria2c-mock');
  assert.equal(talkerArgs[0], '-c', '必须开断点续传');
  assert.equal(talkerArgs[talkerArgs.indexOf('-d') + 1], h.modelsDir);
  assert.equal(
    talkerArgs[talkerArgs.indexOf('-o') + 1],
    `${dub.talkerFileName('Q8_0')}${'.ffgui-partial'}`,
    '先写 .partial',
  );
  // 多连接切片：16 连接 + 16 切片 + 最小切片 1M（aria2 的切片下限）
  assert.equal(talkerArgs[talkerArgs.indexOf('-x') + 1], '16', '每服务器最大连接数');
  assert.equal(talkerArgs[talkerArgs.indexOf('-s') + 1], '16', '切片数');
  assert.equal(talkerArgs[talkerArgs.indexOf('-k') + 1], '1M', '最小切片大小');
  for (const flag of [
    '--file-allocation=none',
    '--max-tries=0',
    '--auto-file-renaming=false',
    '--check-certificate=true',
    '--show-console-readout=true',
    // 控制文件落盘间隔必须很小，否则取消时来不及保存进度
    '--auto-save-interval=1',
    // 注意是 console-log-level：真实 aria2 不认 console-read-level
    '--console-log-level=notice',
  ]) {
    assert.ok(talkerArgs.includes(flag), `缺少参数 ${flag}`);
  }
  assert.equal(talkerArgs[talkerArgs.indexOf('-U') + 1], 'FFGui/1.0 (https://github.com/kisaragychihaya/ffgui)');
  assert.ok(talkerArgs[talkerArgs.length - 1].startsWith(
    'https://huggingface.co/Serveurperso/Qwen3-TTS-GGUF/resolve/main/',
  ), 'URL 放最后');

  // 模型落到最终文件名，没有 .partial 残留
  for (const file of result.files) {
    const target = path.join(h.modelsDir, file);
    assert.equal(fs.readFileSync(target).toString(), 'aria2-body');
    assert.equal(fs.existsSync(`${target}.ffgui-partial`), false);
  }
  // 进度来自 readout 的尺寸对
  const progress = h.events.filter((event) => event.type === 'download-progress');
  assert.equal(progress[0].receivedBytes, 4 * 1024 * 1024);
  assert.equal(progress[0].totalBytes, 8 * 1024 * 1024);
  assert.equal(progress[1].receivedBytes, 8 * 1024 * 1024);
  assert.deepEqual(h.events.map((event) => event.type), [
    'download-start', 'download-progress', 'download-progress', 'download-done',
    'download-start', 'download-progress', 'download-progress', 'download-done',
  ]);
  assert.equal(h.events.find((event) => event.type === 'download-done').bytes, 'aria2-body'.length);
  const status = await h.service.status();
  assert.equal(status.state, 'ok');
  h.cleanup();
});

test('模型下载：aria2 下 ModelScope 的 Q8_0 用镜像仓库地址，Q4_K_M 回退 hf-mirror', async () => {
  // 两次下载各跑一遍：Q8_0 全部走 ModelScope，Q4_K_M 两个文件都回退 hf-mirror
  async function runWith(variant) {
    const calls = [];
    const h = loadService({
      variant: null,
      aria2: { path: 'aria2c-mock' },
      onAria2: ({ record, target, child }) => {
        calls.push(record);
        fs.writeFileSync(target, 'aria2-body');
        child.emit('close', 0);
      },
    });
    const result = await h.service.download(h.sender, variant, 'modelscope');
    const urls = calls.map((record) => record.args[record.args.length - 1]);
    h.cleanup();
    return { cancelled: result.cancelled, urls, files: [...result.files] };
  }

  const q8 = await runWith('Q8_0');
  assert.equal(q8.cancelled, false);
  assert.deepEqual(q8.urls, [
    `https://modelscope.cn/models/leletxh/Qwen3-TTS-GGUF/resolve/master/${q8.files[0]}`,
    `https://modelscope.cn/models/leletxh/Qwen3-TTS-GGUF/resolve/master/${q8.files[1]}`,
  ]);

  const q4 = await runWith('Q4_K_M');
  assert.equal(q4.cancelled, false);
  assert.deepEqual(q4.urls, [
    `https://hf-mirror.com/Serveurperso/Qwen3-TTS-GGUF/resolve/main/${q4.files[0]}`,
    `https://hf-mirror.com/Serveurperso/Qwen3-TTS-GGUF/resolve/main/${q4.files[1]}`,
  ]);
});

test('模型下载：aria2 中途取消保留 .partial 与控制文件（下次 -c 续传）', async () => {
  const partialName = `${dub.talkerFileName('Q8_0')}${'.ffgui-partial'}`;
  let aria2 = null;
  const h = loadService({
    variant: null,
    aria2: 'aria2c-mock',
    onAria2: ({ record, target, child }) => {
      aria2 = { record, target, child };
      fs.writeFileSync(target, 'half-way');
      fs.writeFileSync(`${target}.aria2`, 'control');
      child.stdout.emit('data', Buffer.from('[#1 SIZE:1MiB/8MiB(12%) CN:4 DL:5MiB]\r'));
      // 之后不再输出，等用例取消
    },
  });

  const running = h.service.download(h.sender, 'Q8_0', 'official');
  const deadline = Date.now() + 10000;
  while (!h.events.some((event) => event.type === 'download-progress') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(aria2, '应已启动 aria2c');
  assert.equal(h.service.cancelDownload(), true);

  const result = await running;
  assert.equal(result.cancelled, true);
  assert.deepEqual([...result.files], []);
  // 先 SIGTERM 让 aria2 收尾落盘控制文件
  assert.deepEqual(aria2.child.signals, ['SIGTERM']);
  const partial = path.join(h.modelsDir, partialName);
  assert.equal(fs.existsSync(partial), true, 'aria2 路径取消后半成品必须保留');
  assert.equal(fs.existsSync(`${partial}.aria2`), true, '控制文件保留才能续传');
  assert.equal(fs.existsSync(path.join(h.modelsDir, dub.talkerFileName('Q8_0'))), false);
  assert.equal(h.events.some((event) => event.type === 'download-done'), false);
  const status = await h.service.status();
  assert.equal(status.downloading, null);
  assert.equal(status.state, 'no-model');
  h.cleanup();
});

test('模型下载：aria2 非零退出码报错、保留半成品、错误可读', async () => {
  const h = loadService({
    variant: null,
    aria2: 'aria2c-mock',
    onAria2: ({ target, child }) => {
      fs.writeFileSync(target, 'half-way');
      fs.writeFileSync(`${target}.aria2`, 'control');
      child.stderr.emit('data', Buffer.from('Exception caught\nDownload aborted. URI=https://huggingface.co/x\n'));
      child.emit('close', 1);
    },
  });

  await assert.rejects(
    () => h.service.download(h.sender, 'Q4_K_M', 'official'),
    (err) => err.code === 'FFGUI_DUB_DOWNLOAD' && /exit=1/.test(err.message),
  );
  const errorEvent = h.events.find((event) => event.type === 'download-error');
  assert.ok(errorEvent, '应发出 download-error');
  assert.match(errorEvent.error, /exit=1/);
  assert.match(errorEvent.error, /Download aborted/, '错误里带 aria2 的最后一行输出');
  assert.equal(errorEvent.file, dub.talkerFileName('Q4_K_M'));
  assert.equal(errorEvent.code, 'FFGUI_DUB_DOWNLOAD');

  const partial = path.join(h.modelsDir, `${dub.talkerFileName('Q4_K_M')}.ffgui-partial`);
  assert.equal(fs.existsSync(partial), true, 'aria2 失败也要保留半成品');
  assert.equal(fs.existsSync(`${partial}.aria2`), true);
  assert.equal(fs.existsSync(path.join(h.modelsDir, dub.talkerFileName('Q4_K_M'))), false);
  h.cleanup();
});

test('模型下载：未注入时按环境变量 FFGUI_ARIA2 探测一次并缓存结果', async () => {
  const httpsStub = fakeHttps(() => {});
  const h = loadService({
    variant: null,
    aria2Probe: true,
    env: { FFGUI_ARIA2: 'aria2c-mock' },
    https: httpsStub,
  });

  await h.service.download(h.sender, 'Q8_0', 'official');
  const probes = () => h.spawned.filter((record) => record.cmd === 'aria2c-mock'
    && record.args.includes('--version'));
  assert.equal(probes().length, 1, '应通过 aria2c --version 探测');

  // 第二次下载复用缓存，不再探测
  await h.service.download(h.sender, 'Q4_K_M', 'official');
  assert.equal(probes().length, 1, '探测结果应缓存');
  assert.equal(fs.existsSync(path.join(h.modelsDir, dub.talkerFileName('Q4_K_M'))), true);
  h.cleanup();
});

test('模型下载：空的控制文件在下次 aria2 下载前被清掉，按 .partial 长度续传', async () => {
  // 下载不到 1 秒就被取消会留下 0 字节的 .aria2；带它重试 aria2 直接 exit 1 且无输出
  const states = [];
  const h = loadService({
    variant: null,
    aria2: 'aria2c-mock',
    onAria2: ({ target, child }) => {
      states.push(fs.existsSync(`${target}.aria2`));
      fs.writeFileSync(target, 'aria2-body');
      child.emit('close', 0);
    },
  });
  const partial = path.join(h.modelsDir, `${dub.talkerFileName('Q8_0')}${'.ffgui-partial'}`);
  fs.writeFileSync(partial, 'half-way');
  fs.writeFileSync(`${partial}.aria2`, '');

  const result = await h.service.download(h.sender, 'Q8_0', 'official');
  assert.equal(result.cancelled, false);
  assert.deepEqual(states, [false, false], '空控制文件必须在 spawn 之前删掉');
  assert.equal(fs.readFileSync(path.join(h.modelsDir, dub.talkerFileName('Q8_0'))).toString(), 'aria2-body');
  assert.equal(fs.existsSync(`${partial}.aria2`), false);
  h.cleanup();
});

// ---------- 模型下载：内置 aria2c（随包分发） ----------

test('模型下载：Windows 开发态命中内置 bin/aria2/aria2c.exe，不再探测 PATH', async () => {
  // 内置二进制就放在 appRoot/bin/aria2/ 下（开发态 app.getAppPath() 指向项目根）
  const appPath = tempDir();
  const bundled = path.join(appPath, 'bin', 'aria2', 'aria2c.exe');
  fs.mkdirSync(path.dirname(bundled), { recursive: true });
  fs.writeFileSync(bundled, '');
  const h = loadService({ variant: null, aria2Probe: true, appPath });

  const result = await h.service.download(h.sender, 'Q8_0', 'official');
  assert.equal(result.cancelled, false);
  const aria2Calls = h.spawned.filter((record) => /aria2c/i.test(String(record.cmd)));
  assert.equal(aria2Calls.length, 2, '两个文件各一次 aria2c');
  for (const call of aria2Calls) {
    assert.equal(call.cmd, bundled, '应直接使用内置二进制');
    assert.equal(call.args.includes('--version'), false, '内置二进制命中即信任，不跑探针');
  }
  assert.equal(fs.existsSync(path.join(h.modelsDir, dub.talkerFileName('Q8_0'))), true);
  h.cleanup();
});

test('模型下载：打包态命中 resources/aria2/aria2c.exe', async () => {
  const resourcesPath = path.join(tempDir(), 'resources');
  const h = loadService({
    variant: null,
    aria2Probe: true,
    isPackaged: true,
    appPath: path.join(resourcesPath, 'app.asar'),
    resourcesPath,
  });
  const packedExe = path.join(resourcesPath, 'aria2', 'aria2c.exe');
  fs.mkdirSync(path.dirname(packedExe), { recursive: true });
  fs.writeFileSync(packedExe, '');

  const result = await h.service.download(h.sender, 'Q8_0', 'official');
  assert.equal(result.cancelled, false);
  const aria2Calls = h.spawned.filter((record) => /aria2c/i.test(String(record.cmd)));
  assert.equal(aria2Calls.length, 2);
  for (const call of aria2Calls) {
    assert.equal(call.cmd, packedExe);
    assert.equal(call.args.includes('--version'), false);
  }
  h.cleanup();
});

test('模型下载：内置缺失时回退 PATH 探测 aria2c', async () => {
  const h = loadService({ variant: null, aria2Probe: true, appPath: tempDir() });
  const result = await h.service.download(h.sender, 'Q8_0', 'official');
  assert.equal(result.cancelled, false);
  const probes = h.spawned.filter((record) => record.cmd === 'aria2c' && record.args.includes('--version'));
  assert.equal(probes.length, 1, '没有内置二进制时应探测 PATH');
  const downloads = h.spawned.filter((record) => record.cmd === 'aria2c' && record.args.includes('-c'));
  assert.equal(downloads.length, 2, '探测通过后用 PATH 上的 aria2c 下载');
  h.cleanup();
});

test('模型下载：macOS 打包态命中 resources/bin/aria2/aria2c（整目录复制布局）', async () => {
  const resourcesPath = path.join(tempDir(), 'resources');
  const h = loadService({
    variant: null,
    aria2Probe: true,
    platform: 'darwin',
    isPackaged: true,
    appPath: path.join(resourcesPath, 'app.asar'),
    resourcesPath,
  });
  const packedExe = path.join(resourcesPath, 'bin', 'aria2', 'aria2c');
  fs.mkdirSync(path.dirname(packedExe), { recursive: true });
  fs.writeFileSync(packedExe, '');

  const result = await h.service.download(h.sender, 'Q8_0', 'official');
  assert.equal(result.cancelled, false);
  const aria2Calls = h.spawned.filter((record) => /aria2c/i.test(String(record.cmd)));
  assert.equal(aria2Calls.length, 2, '两个文件各一次 aria2c');
  for (const call of aria2Calls) {
    assert.equal(call.cmd, packedExe, 'macOS 应使用 resources/bin/aria2/aria2c');
    assert.equal(call.args.includes('--version'), false, '内置二进制不跑探针');
  }
  h.cleanup();
});

// ---------- 声音克隆（base 模型 + /v1/audio/voices） ----------

test('声音克隆：参考音频转换 -> 启动 base 引擎 -> 注册音色 -> 合成 -> 释放音色', async () => {
  const h = loadService({ variant: null, baseVariant: 'Q8_0' });
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  const refAudio = path.join(dir, 'speaker.mp3');
  fs.writeFileSync(video, 'video');
  fs.writeFileSync(refAudio, 'audio');
  const subtitle = writeSubtitleFile(dir, [
    { startMs: 0, endMs: 1000, text: '你好' },
    { startMs: 2000, endMs: 3000, text: '世界' },
  ]);

  const result = await h.service.start(h.sender, {
    id: 'job-clone-1',
    video,
    subtitle,
    language: 'chinese',
    voiceMode: 'clone',
    refAudio,
    refText: '这是参考台词',
    variant: 'Q8_0',
  });
  assert.equal(result.cancelled, false);
  assert.equal(result.error, undefined);
  assert.ok(fs.existsSync(result.output));

  // 事件阶段包含 clone -> synthesize -> assemble -> mux
  const types = h.types();
  assert.ok(types.indexOf('phase:clone') < types.indexOf('phase:synthesize'));
  assert.ok(types.indexOf('phase:synthesize') < types.indexOf('phase:assemble'));

  // 引擎加载的是 base talker
  const engineCalls = h.spawned.filter((record) => record.cmd !== 'ffmpeg-mock');
  assert.equal(engineCalls.length, 1);
  assert.ok(engineCalls[0].args[engineCalls[0].args.indexOf('--model') + 1].endsWith('qwen-talker-1.7b-base-Q8_0.gguf'));

  // 注册音色请求包含 wav_b64 与 ref_text
  assert.equal(h.voiceRequests.length, 1);
  assert.equal(h.voiceRequests[0].body.name, dub.CLONE_VOICE_NAME);
  assert.equal(h.voiceRequests[0].body.ref_text, '这是参考台词');
  assert.ok(typeof h.voiceRequests[0].body.wav_b64 === 'string' && h.voiceRequests[0].body.wav_b64.length > 0);
  assert.equal(h.voiceRequests[0].headers.accept, 'application/json');

  // 合成请求携带克隆音色名
  assert.equal(h.speechRequests.length, 2);
  for (const req of h.speechRequests) {
    assert.equal(req.body.voice, dub.CLONE_VOICE_NAME);
    assert.equal(req.body.seed, 0);
  }

  // 任务完成后释放克隆音色并清理缓存
  assert.deepEqual(h.deletedVoices, [dub.CLONE_VOICE_NAME]);
  assert.equal(fs.existsSync(path.join(h.userData, 'dub-cache', 'job-clone-1')), false);
  h.cleanup();
});

test('声音克隆：预检缺失参考音频、缺 base 模型、音频过短、注册失败均有清晰错误码', async () => {
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  const refAudio = path.join(dir, 'ref.wav');
  fs.writeFileSync(video, 'video');
  fs.writeFileSync(refAudio, 'audio');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);

  // 1) 参考音频不存在
  const missingRef = loadService({ variant: null, baseVariant: 'Q8_0' });
  await assert.rejects(
    () => missingRef.service.start(missingRef.sender, {
      id: 'clone-missing-ref', video, subtitle, voiceMode: 'clone', refAudio: path.join(dir, 'nope.wav'),
    }),
    (err) => err.code === 'FFGUI_DUB_REF_AUDIO',
  );
  missingRef.cleanup();

  // 2) 只有 customvoice 没下载 base 模型
  const noBase = loadService({ variant: 'Q8_0' });
  const r2 = await noBase.service.start(noBase.sender, {
    id: 'clone-no-base', video, subtitle, voiceMode: 'clone', refAudio,
  });
  assert.equal(r2.error.code, 'FFGUI_DUB_NO_MODEL');
  assert.equal(r2.error.message, ZH_DUB.errNoBaseModel);
  noBase.cleanup();

  // 3) 参考音频过短（小于 80ms / 3840 字节）
  const tooShort = loadService({ variant: null, baseVariant: 'Q8_0', refWavBytes: wavBytes(16) });
  const r3 = await tooShort.service.start(tooShort.sender, {
    id: 'clone-short', video, subtitle, voiceMode: 'clone', refAudio,
  });
  assert.equal(r3.error.code, 'FFGUI_DUB_REF_AUDIO');
  assert.equal(r3.error.message, ZH_DUB.errRefAudioInvalid);
  tooShort.cleanup();

  // 4) 引擎拒绝注册克隆音色
  const regFail = loadService({
    variant: null,
    baseVariant: 'Q8_0',
    onRegisterVoice: ({ res }) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'boom' } }));
    },
  });
  const r4 = await regFail.service.start(regFail.sender, {
    id: 'clone-reg-fail', video, subtitle, voiceMode: 'clone', refAudio,
  });
  assert.equal(r4.error.code, 'FFGUI_DUB_VOICE_CLONE');
  assert.match(r4.error.message, /boom/);
  assert.deepEqual(regFail.deletedVoices, [], '注册失败不应发 DELETE');
  regFail.cleanup();
});

test('引擎切换：preset 与 clone 间自动重启引擎，base 运行时 speakers 缓存不被清空', async () => {
  const h = loadService({ variant: 'Q8_0', baseVariant: 'Q8_0', voices: ['serena', 'vivian', 'nova'] });
  const dir = tempDir();
  const video = path.join(dir, 'movie.mp4');
  const refAudio = path.join(dir, 'ref.wav');
  fs.writeFileSync(video, 'video');
  fs.writeFileSync(refAudio, 'audio');
  const subtitle = writeSubtitleFile(dir, [{ startMs: 0, endMs: 1000, text: 'A' }]);

  // 1) preset -> customvoice
  await h.service.start(h.sender, { id: 'sw-1', video, subtitle, speaker: 'Vivian' });
  const st1 = await h.service.status();
  assert.equal(st1.engine.modelMode, 'customvoice');
  assert.deepEqual([...st1.speakers], ['serena', 'vivian', 'nova']);

  // 2) clone -> 重启为 base，且 speakers 不被空列表覆盖
  await h.service.start(h.sender, { id: 'sw-2', video, subtitle, voiceMode: 'clone', refAudio });
  const st2 = await h.service.status();
  assert.equal(st2.engine.modelMode, 'base');
  assert.deepEqual([...st2.speakers], ['serena', 'vivian', 'nova']);

  // 3) 切回 preset -> 重启为 customvoice
  await h.service.start(h.sender, { id: 'sw-3', video, subtitle, speaker: 'Serena' });
  const engineCalls = h.spawned.filter((record) => record.cmd !== 'ffmpeg-mock');
  assert.equal(engineCalls.length, 3);
  assert.ok(engineCalls[0].args[engineCalls[0].args.indexOf('--model') + 1].includes('-customvoice-'));
  assert.ok(engineCalls[1].args[engineCalls[1].args.indexOf('--model') + 1].includes('-base-'));
  assert.ok(engineCalls[2].args[engineCalls[2].args.indexOf('--model') + 1].includes('-customvoice-'));
  assert.equal(engineCalls[0].child.killed, true);
  assert.equal(engineCalls[1].child.killed, true);
  h.cleanup();
});

test('模型下载：已有同变体 tokenizer 时下载 base 模型会跳过 tokenizer', async () => {
  const urls = [];
  const body = Buffer.from('base-talker-body');
  const httpsStub = fakeHttps((url, opts, cb) => {
    urls.push(url);
    cb(fakeResponse({ statusCode: 200, headers: { 'content-length': String(body.length) }, chunks: [body] }));
  });
  // 已存在 customvoice Q8_0（含 tokenizer Q8_0）
  const h = loadService({ variant: 'Q8_0', https: httpsStub });
  const before = await h.service.status();
  assert.equal(before.models.customvoice.present, true);
  assert.equal(before.models.base.present, false);

  const result = await h.service.download(h.sender, 'Q8_0', 'official', 'base');
  assert.equal(result.cancelled, false);
  assert.equal(result.modelMode, 'base');
  assert.equal(urls.length, 1, '已存在的同变体 tokenizer 不应重复下载');
  assert.ok(urls[0].endsWith(dub.talkerFileName('Q8_0', 'base')));

  const after = await h.service.status();
  assert.equal(after.models.customvoice.present, true);
  assert.equal(after.models.base.present, true);
  assert.equal(after.models.base.variant, 'Q8_0');
  h.cleanup();
});
