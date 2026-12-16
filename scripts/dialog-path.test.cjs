// 主进程文件对话框“记住上次目录”回归：不依赖真实 Electron，用假 dialog/app 验证
// defaultPath 注入、目录记录、config.json 合并持久化与同步/异步接口。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installDialogPathMemory } = require('../main/dialogPath');

function setup(t, config) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffgui-dialogpath-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userData = path.join(root, 'userData');
  const media = path.join(root, 'media');
  const other = path.join(root, 'other');
  for (const dir of [userData, media, other]) fs.mkdirSync(dir, { recursive: true });
  if (config !== undefined) {
    fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify(config), 'utf8');
  }
  return { root, userData, media, other, app: { getPath: (name) => {
    assert.equal(name, 'userData');
    return userData;
  } } };
}

function readConfig(userData) {
  return JSON.parse(fs.readFileSync(path.join(userData, 'config.json'), 'utf8'));
}

function writeConfig(userData, config) {
  fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify(config), 'utf8');
}

test('打开文件：首次不注入，选择后合并持久化目录；取消不覆盖且不改动调用方 options', async (t) => {
  const { userData, media, app } = setup(t, { theme: 'dark', language: 'en' });
  const file = path.join(media, 'clip.mp4');
  fs.writeFileSync(file, 'x');
  const calls = [];
  let reply = { canceled: false, filePaths: [file] };
  const dialog = {
    showOpenDialog: async (win, options) => {
      calls.push({ win, options });
      return reply;
    },
  };
  assert.equal(installDialogPathMemory({ dialog, app }), true);
  assert.equal(installDialogPathMemory({ dialog, app }), false, '重复安装不得二次包装');

  const win = { id: 1 };
  const first = { title: '选择媒体', properties: ['openFile'], filters: [{ name: 'all', extensions: ['*'] }] };
  const result = await dialog.showOpenDialog(win, first);
  assert.equal(result.filePaths[0], file);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].win, win);
  assert.equal(calls[0].options.title, '选择媒体');
  assert.equal(calls[0].options.defaultPath, undefined, '没有历史目录时保持原样');
  assert.equal(calls[0].options.properties[0], 'openFile');
  assert.equal(Object.hasOwn(first, 'defaultPath'), false, '不得改动调用方传入的 options');
  assert.deepEqual(readConfig(userData), { theme: 'dark', language: 'en', lastDialogDir: media });

  reply = { canceled: true, filePaths: [] };
  await dialog.showOpenDialog(win, { title: '第二次', properties: ['openFile'] });
  assert.equal(calls[1].options.defaultPath, media, '上次选文件后从所在目录开始');
  assert.equal(readConfig(userData).lastDialogDir, media, '取消不得改变已记住的目录');
});

test('保存对话框：相对文件名拼到最近目录，显式绝对路径保持，保存后更新目录', async (t) => {
  const { userData, media, other, app } = setup(t);
  writeConfig(userData, { lastDialogDir: media });
  const calls = [];
  let reply = { canceled: false, filePath: path.join(other, 'shot.png') };
  const dialog = {
    showSaveDialog: async (win, options) => {
      calls.push(options);
      return reply;
    },
  };
  installDialogPathMemory({ dialog, app });
  const win = {};

  const relative = { title: '抓帧', defaultPath: 'frame.png' };
  await dialog.showSaveDialog(win, relative);
  assert.equal(calls[0].defaultPath, path.join(media, 'frame.png'), '只给文件名时仍从最近目录开始');
  assert.equal(relative.defaultPath, 'frame.png', '不修改调用方 options');
  assert.equal(readConfig(userData).lastDialogDir, other, '保存成功后记住产物所在目录');
});

test('保存对话框：显式绝对默认路径不覆盖，但成功保存后的目录仍会被记住', async (t) => {
  const { userData, media, other, app } = setup(t);
  writeConfig(userData, { lastDialogDir: media });
  const calls = [];
  let reply = { canceled: true, filePath: '' };
  const dialog = {
    showSaveDialog: async (win, options) => {
      calls.push(options);
      return reply;
    },
  };
  installDialogPathMemory({ dialog, app });
  const explicit = path.join(media, 'record.webm');
  await dialog.showSaveDialog({}, { title: '录屏', defaultPath: explicit });
  assert.equal(calls[0].defaultPath, explicit, '录屏等显式默认位置不得被历史目录改写');

  const target = path.join(other, 'custom.webm');
  reply = { canceled: false, filePath: target };
  await dialog.showSaveDialog({}, { title: '录屏', defaultPath: explicit });
  assert.equal(readConfig(userData).lastDialogDir, other, '即使用显式默认路径，选到新目录也要记住');
  reply = { canceled: true, filePath: '' };
  await dialog.showSaveDialog({}, {});
  assert.equal(calls[2].defaultPath, other, '后续未指定目录的对话框使用新目录');
});

test('选择目录：记住所选目录本身，下一次无默认路径的打开/保存从该目录开始', async (t) => {
  const { userData, other, app } = setup(t, {});
  const calls = [];
  let reply = { canceled: false, filePaths: [other] };
  const dialog = {
    showOpenDialog: async (win, options) => {
      calls.push(options);
      return reply;
    },
    showSaveDialog: async (win, options) => {
      calls.push(options);
      return { canceled: true, filePath: '' };
    },
  };
  installDialogPathMemory({ dialog, app });
  await dialog.showOpenDialog({}, { properties: ['openDirectory', 'createDirectory'] });
  assert.equal(readConfig(userData).lastDialogDir, other, '目录选择器应记住所选目录而不是其父目录');
  await dialog.showSaveDialog({}, {});
  assert.equal(calls[1].defaultPath, other);
});

test('同步接口：同一套补全/记录逻辑，失效的历史目录不注入', (t) => {
  const { root, userData, media, other, app } = setup(t);
  writeConfig(userData, { lastDialogDir: path.join(root, 'missing') });
  const file = path.join(media, 'clip.mp4');
  fs.writeFileSync(file, 'x');
  const calls = [];
  const dialog = {
    showOpenDialogSync: (win, options) => {
      calls.push(options);
      return [file];
    },
    showSaveDialogSync: (win, options) => {
      calls.push(options);
      return path.join(other, 'out.png');
    },
  };
  installDialogPathMemory({ dialog, app });
  assert.deepEqual(dialog.showOpenDialogSync({}, { properties: ['openFile'] }), [file]);
  assert.equal(calls[0].defaultPath, undefined, '已删除的历史目录不得作为 defaultPath');
  assert.equal(readConfig(userData).lastDialogDir, media);

  assert.equal(dialog.showSaveDialogSync({}, {}), path.join(other, 'out.png'));
  assert.equal(calls[1].defaultPath, media);
  assert.equal(readConfig(userData).lastDialogDir, other);
});
