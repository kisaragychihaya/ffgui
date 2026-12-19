# 测试与已知问题

面向 AI 编码代理的补充文档（由 AGENTS.md 索引）。新增测试文件、发现新的限制时同步更新本文。

## 测试方式

`npm test` 跑 `scripts/regression.test.cjs` + `scripts/i18n.test.cjs` + `scripts/cdrip.test.cjs`
+ `scripts/cd-ui.test.cjs` + `scripts/record-ui.test.cjs` + `scripts/merge-ui.test.cjs`
+ `scripts/dub.test.cjs` + `scripts/dub-ui.test.cjs` + `scripts/imgconv.test.cjs`
+ `scripts/updater.test.cjs` + `scripts/build-delta.test.cjs` + `scripts/taskgate.test.cjs`
+ `scripts/dialog-path.test.cjs`，生成独立
临时媒体并自动清理；字幕配音（dub）的专项测试是 `scripts/dub.test.cjs`（主进程：引擎路径解析、
ffmpeg 命令组装、字幕条目解析与时间轴
换算、模型下载的 https/aria2 两条路径与内置 aria2c 路径解析——aria2 用注入的假 spawn，
默认注入 `aria2: false` 避免真探测 PATH；请求体断言 voice = 所选说话人、seed 固定 0，
DEFAULT_SPEAKERS 九项与 normalizeSpeaker 的归一（大小写不敏感、非字符串/名单外回默认
Vivian，服务层再验一次非法说话人不报错照常配音）；服务层另验引擎就绪后说话人以
/v1/audio/voices 实测为准（status().speakers 原样下发、静态外新名字放行、静态内名字
仍按显示写法归一）；配音成功链路上还覆盖三条防静默产出的自检：空 data
段的 WAV 在第 N 条就报 FFGUI_DUB_SYNTH、组装音轨全静音报 FFGUI_DUB_SILENT（假 ffmpeg 按
`volumedetect` 参数分支回 -91.0 dB）、成品音轨数不对报 FFGUI_DUB_MUX 并删成品。mock 用
`producedOutputs` 记住本任务写出的文件来区分「源探测」与「混流后回探」，判别混流调用要看
2 个 -i 且无 -filter_complex——组装命令里也有 -map（[dubout]），不能拿 -map 判；混音分支
（mix = true）自带 -filter_complex，该判据不适用，按「args 最后一个元素 = 输出路径」定位）；
混音模式另有专项：argv 含 `[1:a]volume=<dB>dB` + `amix=inputs=2:duration=longest:normalize=0`
+ `-ac 2`、只有一次 `-c:a`、无 `-map 1:a:0` 与多轨 disposition、源无音轨时退化为单配音轨，
映射表按输出容器断言——MKV 为 `['0:v','[mixout]','0:s?','0:t?']` 且带 `-c:t copy`
（keepSubtitle=false 时附件仍带），MP4 明确不带 `0:t?` / `-c:t`（MP4 无附件概念，硬 map 会
让 muxer 报 codec not currently supported in container），
validateDubJob 的 mix（只认布尔 true）/ mixVolumeDb（越界钳制到 -30~+12、非数值回 0），服务层
再验混音成功（回探期望 1 条）与回探到 2 条时报 FFGUI_DUB_MUX；并发锁另有专项：探测按
`probeDelayMs` 延迟、第一个任务停在预检窗口时，第二个 `start` 必须报 FFGUI_DUB_BUSY，
预检期 `cancel` 必须 kill 探测子进程、不启动引擎/合成，以 `done(cancelled)` 收尾并释放槽位；
测试桩的 `child.kill` 会补发 `close`（真实子进程行为），因为探测只监听 `close`；dub 页的渲染层
专项 `scripts/dub-ui.test.cjs` 用 vm 截取 `setSubtitle` / `loadStatus` 并注入真实
`locales/zh-CN.json`，覆盖字幕 A/B 乱序与重复状态查询的旧快照；
渲染层异步竞态测试（`record-ui.test.cjs`、`merge-ui.test.cjs`、`dub-ui.test.cjs`，以及
`cd-ui.test.cjs` 末尾的 CD 竞态用例）共用 `scripts/ui-test-utils.cjs`：按函数名从页面 IIFE
截取实现，在 vm 上下文注入 `state` / `els` / `window.ffgui`，用 deferred Promise 控制
getUserMedia、getDisplayMedia、文件/字幕探测与 MusicBrainz 查询的返回时机。覆盖录屏取消
麦克风后迟到流全部 stop、来源采集防重入与 starting/recording 时迟到流关闭，合并页 clear/start
后旧 probe 不入队、多次添加按调用顺序落地、字幕 A/B 乱序，配音字幕与 loadStatus 竞态，CD 换盘/
新查询/重新探测后迟到的 release 与 lookup。该工具只是测试辅助，不单独列入 `npm test`；
侧车/页面专项用
`node --test scripts/disc.test.cjs scripts/disc-sidecar.test.cjs scripts/disc-ui.test.cjs`，
Rust 侧车 `cd native/ffgui-disc && cargo test --locked`。`disc-ui.test.cjs` 用 vm 抽取
`html/js/disc.dvd.js` 与 `html/js/disc.type.js` 的「纯逻辑」段求值，并注入真实
`locales/zh-CN.json` 作为 `window.i18n.t`，因此它同时校验用户看到的中文原文；
`cd-ui.test.cjs` 对 `html/js/disc.cd.js` 同样处理。
`regression.test.cjs`、`disc.test.cjs` 用 vm 加载主进程文件时，
`require` 桩需把 `'./i18n'` 映射到 `main/i18n.js`（否则沙箱里解析不到同目录模块）；
`cdrip.test.cjs` 还需把 `'./ffmpeg'` 映射到返回假路径的桩，并 mock
`child_process.spawn`（否则测试会去调真实 ffmpeg / 光驱）；
`imgconv.test.cjs` 同样用 vm 加载 `main/imgconv.js`，注入假 `./i18n`（记录主进程词典键）、
假 `./ffmpeg`（runFfmpegTask / buildOutputPath / beginFfmpegTask / endFfmpegTask / 取消标记桩）、
假 electron（收集
ipcMain.handle 与文件对话框）和假 `child_process.spawn`，断言八种格式的编码器、
画质档、`-frames:v 1` / `-n` / `-progress pipe:1` / 输出路径、-update 与 ico 缩放参数，
并覆盖批量任务、取消、IPC 注册；最后一个用例用 `FFMPEG` 或 `bin/ffmpeg.exe` 实跑
lavfi PNG → ICO，验证文件存在且能按 ico 解码（没有 ffmpeg 时自动跳过）。
应用自动更新（`updater.test.cjs`）用 vm + mock electron 加载 `main/updater.js`（`https` /
`child_process.spawn` / `./taskgate` 均为桩，不 require 真实 electron、不联网）：覆盖
semver 比较、delta 适用性（fromVersion / arch / packageSha256 / 源文件哈希，任一不符即
回退 full）、Range 断点续传（206 追加、200 从头覆盖、416 丢弃半成品重试）、下载完成
sha256 失败重试与最终 `FFGUI_UPDATE_VERIFY`、4 小时自动检查限频、启动清理（保留
`pending.json` 指向的包、删其余旧包/半成品）、apply 的 `FFGUI_UPDATE_BUSY` /
`FFGUI_UPDATE_SPAWN` 与状态事件 payload 契约（state 取值集合、apply delta|full、
progress 0..1）。下载响应体的空闲看门狗用注入的假 `setTimeout`（可手动触发 60s 超时，不真等）
验证：响应头后挂起只推一次 `FFGUI_UPDATE_NETWORK`、响应体被销毁、`activeDownload` 清理后
再次检查能重下成功，收到数据会重置计时且成功路径不留定时器；另断言全量包兜底按目标架构
选包（x64 不选 arm64、只有异架构时不下载）。增量包生成（`build-delta.test.cjs`）同样 vm
加载并 mock `spawnSync`：
`scanDiff` 差异分类、`assignPatchNames` basename 冲突改名、`renderDeltaNsh` 顺序与 `$`
转义、xdelta3 不可用或回放哈希不一致时回退 copy、补丁成功时的 manifest 与 payload 布局；
不依赖真实 xdelta3 与 makensis。
能力探测与有界并发回归也在 `regression.test.cjs`（vm + 假 `execFile`，不依赖真实 ffmpeg）：
并发 `getCapabilities` 只完整探测一次（四条查询各一次、硬件试编码一轮），之后命中缓存只跑
`-version` 校验；`clearCapsCache` 之后旧探测仍返回给原调用者但不写缓存、下一次调用重新探测；
试编码的完成顺序与 `-encoders` 顺序相反时峰值并发仍 ≤ 2、`broken` 落在正确的编码器上；
`probeMediaFiles`（合并与 `ffgui:probeMedia` 共用）9 个输入峰值并发 ≤ 4 且结果按输入顺序；
缓存 rename 失败时删掉临时文件，调用方仍拿到探测结果。
录屏写盘/重封装回归写在 `regression.test.cjs` 末尾，用 vm 加载 `main/ffmpeg.js` 并注入
假 fs / 假写流 / 假 `execFile`：`recordStart` 只有 'open' 成功才 resolve(true)（open 前
`isRecording()` 已为 true、open 失败移出登记且不冒未捕获 error）、open 途中 `recordDiscard`
不残留空文件、写盘报错后迟到分块与 finish 都安全、`recordFinish` 在 error+end 与
end+迟到 error 两种顺序下都只收尾/重封装一次、重封装产物完整时替换原文件、直接 rename
失败回退备份流程仍能换入、替换彻底失败时原文件内容不变且临时/备份都清理、存在残留
`.ffgui-backup` 时放弃替换且原文件与备份都不动。生命周期另有两项：`recordDiscard` 在写流
'close' 未落地前 `isRecording()` 仍为 true 且 Promise 不 resolve，close 后文件删除、登记释放，
迟到 error 不重复 unlink；`recordFinish` 在 end 回调与 remux 都被挂住时 `isRecording()` 仍为
true、第二次 finish 返回同一 Promise、finishing 后写分块被拒、`discardRecord` /
`discardOpenRecords` 只等保存完成而不删文件，完成后登记释放且文件保留。
退出等待（`taskgate.test.cjs`）用 vm 加载 `main/taskgate.js`，四个任务模块全用桩（不 require
真实 electron/ffmpeg、不退出应用）：验证 `waitIdle` 空闲即返回、`shutdown` 取消后轮询到
任务真正落地才 resolve、任务拒绝释放时按 `timeoutMs` 超时放行、并发 shutdown 共享同一
Promise 且只取消一次、`isBusy()` 抛错按空闲处理；dub 桩的 `isRunning` 恒为 false、只有
`isBusy` 反映下载，确保下载中 taskgate 仍忙碌且取消会转调 `dub.cancelActive`。
文件对话框最近目录（`dialog-path.test.cjs`）直接 require `main/dialogPath.js`，用真实临时目录 +
假 dialog/app：验证首次无历史不注入且不改调用方 options、选择文件后合并写入 config.json 的
`lastDialogDir`（保留 theme/language）、取消不覆盖、保存对话框相对文件名拼到最近目录而显式
绝对默认路径保持、保存/目录选择后更新、同步接口、失效历史目录不注入、重复安装不二次包装。
`regression.test.cjs` 另覆盖：preload `pathToFileUrl` 经同步 IPC 委托主进程
`pathToFileURL`，对 Windows/POSIX 空格、中文、`#/?%` 正确百分号编码；抓帧失败保留旧 PNG、
成功才换入、取消 kill 实际子进程；录屏转 MP4 的 `-n`；五语言运行时 pak 裁剪；单实例锁与
第二实例恢复/聚焦。
多语言改动后另需 `npm start` 逐页切换语言核对（含主进程报错与文件对话框标题）。手工验证：
`npm start` 后用 `test_media/` 示例文件走一遍转码（含拖拽、取消、进度），观察主进程 `[ffgui]` /
`[ffmpeg]` 日志；录屏页验证录制（含系统声音/麦克风勾选、取消清理半成品、转 MP4）；
统一光盘页（disc.html）验证类型切换、ISO/目录/光驱的探测、选轨、抓取与取消（视频盘需真实
光盘环境）；选「音乐 CD」后验证光驱枚举、读 TOC、MusicBrainz 查询与填充、逐轨抓 FLAC 与
取消（需真实音乐 CD）；
字幕配音页验证引擎启动（无引擎时报错是否可读）、模型下载与三源切换（官方 / hf-mirror /
ModelScope；选 ModelScope + Q4_K_M 时主进程会打 `[ffgui]` 日志并回退 hf-mirror，Q8_0 才真正
走 modelscope.cn。用随包内置的 aria2c：
Windows 是 `resources/aria2/aria2c.exe`，macOS 是 `resources/bin/aria2/aria2c`。下载中途取消、
重进页面再点下载应续传而不是从 0 开始；`FFGUI_ARIA2` 指向不存在的路径 + PATH 里也没有
aria2c 时，应自动回退内置 https 下载）、
逐条合成试听、混流输出与取消清理（需 `bin/tts/` 中有 tts-server 或设置 `FFGUI_TTS_SERVER`）、
「混音输出」勾选后成品只剩一条音轨（播放器里切不到原声）、配音音量能听出变化（-30 dB 几乎只剩
原声，+12 dB 配音明显压过原声）、未勾选时音量输入应禁用且提示行切回「原音轨保留」那段；
图片互转页验证八种格式互转（含动图只取首帧、jpg/webp 画质档、ico 自动限 256 边长）、
批量队列与不覆盖已有文件、取消后不残留半成品；
自动更新（仅 Windows 安装包版本生效，开发模式与 macOS/Linux 是 no-op）验证：装好旧版本后
启动，`userData/updates/` 出现 `*.partial`，下载完成后保留安装包与 `pending.json`；首页横幅
进度推进，`downloaded` 时点「立即重启更新」前先跑一个任务应提示忙、任务结束后即可静默安装；
点「稍后」后切换页面再回首页不再提示（同一窗口会话），重启应用仍提示「已就绪」；升级完成后
旧包与 `pending.json` 被清理；断网启动只在主进程留 `[ffgui]` 日志、不弹横幅；手动检查失败
才显示错误行；
任务执行中点窗口右上角关闭按钮应弹二次确认：选「继续任务」留在页面且任务照常跑完，
选「取消任务并退出」后任务被取消、半成品被清理（录屏录制中应删除未完成的 webm）、窗口退出；
确认退出后应立即在日志里看到「任务已全部结束（Nms）」，而不是固定等 500ms。录屏输出到
无权限目录/磁盘写满时应提示写盘失败而不是崩溃；录制完成后播放器能拖动进度条（重封装成功）。
同样在任务中点菜单退出/关窗，应用应取消任务并在收尾后退出，重复点退出不能卡死。

## 已知问题

- 图标为 `assets/imgs/` 下像素风胡萝卜（icon.png / icon.ico / icon.icns，命名必须与
  `packagerConfig.icon` 一致，electron-packager 才能按平台自动选扩展名），由
  `packagerConfig.icon`、index.js 窗口图标与各 HTML favicon 引用
- 体积较大：`bin/ffmpeg.exe`（约 140–210MB）经 extraResource 原样分发且不进 asar，
  `packagerConfig.ignore` 中的 `/^\/bin($|\/)/` 规则不要删除。已做精简：不带 ffprobe、
  packageAfterCopy 裁剪 Electron 语言包（仅 zh-CN/en-US，省约 45MB）、删除仅 WebGPU 使用的
  dxcompiler.dll/dxil.dll（省约 26MB）与运行时无引用的 LICENSES.chromium.html（省约 19MB），
  Rust 侧车启用 `profile.release` 的 strip/LTO/codegen-units=1（11.3MB → 9.5MB），
  arm64 载荷约 420MB、安装包约 119MB；如仍嫌大可把 CI 的 ffmpeg 换成 gyan.dev essentials
  构建（33MB，但会失去 libxvid/libkvazaar/libopenh264/prores_ks/ac3/eac3 等编码能力，需评估）
- `packagerConfig.ignore` 已排除全部构建期文件（`tools/`、`makers/`、`assets/installer.nsi`、
  `_cdp_debug.js`、`.github/`、`docs/`、各类 md）。其中 `/^\/tools($|\/)/` 尤其重要：
  `tools/nsisbi/` 是本机跑过 `npm run make` 后才出现的 NSISBI 编译器（377 个文件），漏排会
  整份打进 asar（实测 447 → 63 个条目）。新增构建脚本/工具目录时记得同步这里；CI 的 ffmpeg
  解压残留也曾漏排（`ffmpeg-<版本>-full_build/` 约 860MB 进 asar，安装包 149 → 493MB），现在
  workflow 解压到 `$RUNNER_TEMP` 且 ignore 兜底 `/^\/ffmpeg-.*/`，**新增 CI 解压步骤时
  不要往仓库根目录留大目录**
- `package.json` 中 `allowScripts` 是非 npm 标准字段（模板残留），当前无实际作用
- 多语言：ja / ko 译文由本仓库维护，专业术语（编码器 / 容器 / 预设名）已统一，但措辞未经母语
  审校；新增文案须同时补齐五种语言（`scripts/i18n.test.cjs` 会拦键集合与占位符不一致）。
  主进程已发出的日志行不会因切换语言回溯翻译（只影响之后新产生的消息）
- 录屏限制：系统声音走 'loopback' 回环仅 Windows 支持（macOS/Linux 无系统级回环，只能录麦克风）；
  MediaRecorder 画质只能控码率（无 CRF），帧率跟随屏幕；录屏与转码等任务沿用全局单任务假设
  （页面隔离保证不并发）。MediaRecorder 原生产出直播式 WebM（无 Cues 快进索引与有效总时长），
  保存时主进程已自动 `ffmpeg -c copy` 重封装补全（remuxRecordInPlace，失败保留原始文件）；
  老的损坏文件可手动 `ffmpeg -i in.webm -c copy out.webm` 修复
- 光盘抓取限制：物理光驱代码已接入（open_scan/DiscSession）但未真机验证，本机无光驱；AACS
  keydb 需用户自备本地 KEYDB.cfg，在线密钥服务禁用；BD+ 盘未验证；`bin/disc/ffgui-disc.exe`
  （约 9.5MB，已启用 strip/LTO）随 extraResource 分发，三个 CI 平台均先构建对应架构侧车再打包
- CD 抓轨限制：**必须内置带 `--enable-libcdio` 的 ffmpeg**，否则光驱枚举后仍读不出 TOC
  （Windows 的 gyan full_build 已带；macOS 自建构建需在 configure 里显式加
  `--enable-libcdio`；Linux 取决于系统 ffmpeg）。未真机验证（本机无光驱），仅
  `scripts/cdrip.test.cjs` 以 mock spawn 覆盖了 TOC 解析、DiscID、参数组装与取消清理。
  MusicBrainz 查询需联网；查询失败不阻塞抓轨（保留手动填写）。CD 抓轨与光盘抓取在
  disc.html 统一入口（手动选「视频光盘 / 音乐 CD」，任务运行中禁止切换类型，防并发读写
  同一光驱），但仍是两条独立流水线：前者走 `main/cdrip.js`（FFmpeg libcdio，输出 FLAC），
  后者走 `main/disc.js` + Rust 侧车（DVD/BD，输出 MKV/MP4），互不复用对方的单任务锁
- 字幕配音（dub）限制：Windows x64 的 CPU 与 Vulkan 两种后端**已在本机实测编出并跑通
  `--help`**（cmake 用 CLion 自带、VS 2022、Vulkan SDK 1.4.350.0），macOS 与 Windows arm64 的
  构建仍未验证。Windows x64 走 Vulkan（AMD/Intel 显卡首选，NVIDIA 也能跑但不如 CUDA 快），
  macOS 与 Windows arm64 **仅 CPU**（macOS 的 Metal 由 ggml 在 APPLE 下默认开启，MoltenVK
  未做）；运行期还要求机器有可用的 Vulkan 驱动，否则 Vulkan 版起不来。ggml 默认按**动态库**
  构建，`bin/tts/` 里必须同时有 `ggml*.dll`（缺了 tts-server 直接起不来）。模型是 talker +
  tokenizer 两个 GGUF，不随包分发，首次使用下载到 `userData/tts-models/`。talker 支持
  **customvoice**（内置固定说话人，默认）与 **base**（声音克隆，需选择参考音频，可选填写
  参考台词）两种模式，共用同变体 tokenizer（下载时自动跳过已存在的 tokenizer）。声音克隆经
  `ffmpeg` 转成 24kHz 单声道 WAV（上限 30 秒，至少 80ms）后通过 `POST /v1/audio/voices` 注册为
  `ffgui_clone`，合成完 `DELETE` 释放。`scripts/dub.test.cjs` 已覆盖 `base` 模型下载/回退、
  参考音频参数与校验、完整克隆链路、错误处理、模式切换重启与 speakers 缓存保护；
  `scripts/dub-ui.test.cjs` 已覆盖 `modelModeOf` / `modelReadyForMode` / `validateDubJob` /
  `buildDubJob`。说话人静态兜底 `DEFAULT_SPEAKERS` 九项
  （Serena/Vivian/Uncle Fu/Ryan/Aiden/Ono Anna/Sohee/Eric/Dylan，与 GGUF 转换版实测的
  `qwen3-tts.codec.speaker_names` 一致；注意别照抄 Qwen 官方模型卡的名字，两套不是一回事），
  引擎就绪后一律以 `/v1/audio/voices` 实测为准（status().speakers 下发、归一放行的动态名单），
  上游转换器增删说话人自动适应；合成请求逐条带 `voice` 与 `seed = 0`；说话人不影响
  识别/断句，只换音色。下载源可选官方
  HuggingFace、hf-mirror.com、ModelScope（页面「下载源」下拉，值 official / hfmirror /
  modelscope）：ModelScope 用的是第三方搬运仓库 `leletxh/Qwen3-TTS-GGUF`，只有 Q8_0 的两个
  文件，**选它并下载 Q4_K_M 时两个文件都会自动回退 hf-mirror**（控制台有 `[ffgui]` 日志）。
  下载优先用 aria2c：Windows 随包内置 `resources/aria2/aria2c.exe`
  （x64 为原生构建，WOA 用同一份 x64 由 Win11 系统模拟执行），macOS 随包内置原生编译的
  `resources/bin/aria2/aria2c`（静态 OpenSSL，`--with-ca-bundle=/etc/ssl/cert.pem`），Linux 与
  其他没有内置二进制的场合探 PATH；`FFGUI_ARIA2` 可指定可执行文件。aria2 走 `-c` 断点续传：
  取消/失败保留
  `.ffgui-partial` 与 `.aria2` 控制文件供下次续传，模型文件只在 aria2 退出码 0 后才 rename
  出现，不会被误认成已下载；四级探测都没命中才回退内置 https 实现，该路径失败即删半成品；
  一次下载内不切换实现。**macOS 的 aria2c 由 CI 现编**（官方没有 darwin 构建），编译失败时
  打包继续但没有内置二进制；WOA 的内置二进制是 x64，靠系统模拟运行。
  引擎缺失或启动失败必须明确报错，
  不能静默产出无人声音轨。引擎路径可用 `FFGUI_TTS_SERVER` 覆盖。默认输出策略是「源音轨全保留 +
  追加一条配音轨」，并把配音设为默认音轨（源音轨的 default 摘掉）；页面另有「混音输出」开关
  （job.mix），勾选后源音轨与配音 amix 成唯一一条音轨、源音轨不再单独存在，配音侧音量可调
  -30~+12 dB（mixVolumeDb）。**「只保留配音、丢掉原声」仍没有直接选项**：混音是叠加而不是替换，
  想完全去掉原声得等后续再加「替换原声」开关。字幕流的写法按**输出容器**选：MP4 系列转
  mov_text、其余 `-c:s copy`（混音分支用 `-map 0:s?`）。因此**源字幕是 mov_text 的 MP4 转 MKV
  会失败**（matroska 不支持 mov_text，报 `Subtitle codec mov_text is not supported`）——实测
  混音与多轨两个分支都一样，属既有行为，真要转化得改 `-c:s copy` 为按容器挑文本字幕编码器
  （图片字幕 PGS/VobSub 又要另走一路）。**附件流（attachment，含字体）只有 MKV 能装**：混音分支
  因为不再 `-map 0`，会显式 `-map 0:t?` + `-c:t copy` 保留（实测 MKV→MKV 字体附件字节一致），
  但 MP4 输出刻意不 map——硬 map 会让 mp4 muxer 报 `codec not currently supported in
  container` 直接失败，所以 MKV 源混音输出 MP4 时行为是「成功但丢附件」。多轨分支（`-map 0`
  + `-c copy`）在同样场景（MKV 带附件 → MP4）今天就会失败，仍属既有问题，未在本次改动范围内修。
  体积：Vulkan 版约 41MB
  （其中 `ggml-vulkan.dll` 38MB，含编译好的 shader），CPU 版约 2.5MB，安装包随之增大
