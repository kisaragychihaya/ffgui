// 文件对话框最近目录：Electron 43 起，未传 defaultPath 时固定从下载目录开始，
// 不再沿用系统记住的上次位置。主进程入口包装四个文件对话框方法：
// 未指定目录时补 defaultPath，成功选择/保存后把所在目录合并写入
// userData/config.json 的 lastDialogDir 字段（与主题、语言共用配置文件）。
const fs = require('fs');
const path = require('path');

const CONFIG_FILE = 'config.json';
const CONFIG_KEY = 'lastDialogDir';
const INSTALLED = Symbol.for('ffgui.dialogPathMemoryInstalled');

function configPath(app) {
  return path.join(app.getPath('userData'), CONFIG_FILE);
}

function readConfig(app) {
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath(app), 'utf8'));
    return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
  } catch {
    return {}; // 配置文件不存在或损坏时按空配置处理
  }
}

function isDirectory(dir) {
  if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir)) return false;
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

// 只在没有指定目录（或只给了文件名）时补最近目录；
// 显式传入的绝对默认路径保持原样，避免覆盖录屏等功能的既有默认位置。
function applyDefaultPath(options, lastDir) {
  if (!lastDir) return options;
  const base = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const next = { ...base };
  const value = base.defaultPath;
  if (value === undefined || value === null || value === '') {
    next.defaultPath = lastDir;
  } else if (typeof value === 'string' && !path.isAbsolute(value)) {
    next.defaultPath = path.join(lastDir, value);
  }
  return next;
}

function installDialogPathMemory({ dialog, app }) {
  if (!dialog || !app) throw new TypeError('installDialogPathMemory 需要 dialog 与 app');
  if (dialog[INSTALLED]) return false;

  let lastDir = readConfig(app)[CONFIG_KEY];
  if (!isDirectory(lastDir)) lastDir = '';

  function remember(dir) {
    if (!isDirectory(dir)) return;
    lastDir = dir;
    const cfg = readConfig(app);
    if (cfg[CONFIG_KEY] === dir) return; // 目录未变化时不重复写盘
    cfg[CONFIG_KEY] = dir;
    try {
      fs.writeFileSync(configPath(app), JSON.stringify(cfg, null, 2), 'utf8');
    } catch (err) {
      console.error('[ffgui] 保存最近对话框目录失败:', err.message);
    }
  }

  function patchedArgs(rawArgs) {
    const idx = rawArgs.length >= 2 ? 1 : 0;
    const args = rawArgs.slice();
    if (args.length === 0) args.push(undefined);
    args[idx] = applyDefaultPath(args[idx], lastDir);
    return { args, options: args[idx] };
  }

  function rememberOpen(result, options) {
    if (!Array.isArray(result) || !result[0]) return;
    const selected = result[0];
    const properties = options && options.properties;
    const wantsDirectory = Array.isArray(properties) && properties.includes('openDirectory');
    remember(wantsDirectory ? selected : path.dirname(selected));
  }

  if (typeof dialog.showOpenDialog === 'function') {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async function (...rawArgs) {
      const { args, options } = patchedArgs(rawArgs);
      const result = await original.apply(this, args);
      if (result && !result.canceled) rememberOpen(result.filePaths, options);
      return result;
    };
  }

  if (typeof dialog.showSaveDialog === 'function') {
    const original = dialog.showSaveDialog;
    dialog.showSaveDialog = async function (...rawArgs) {
      const { args } = patchedArgs(rawArgs);
      const result = await original.apply(this, args);
      if (result && !result.canceled && result.filePath) remember(path.dirname(result.filePath));
      return result;
    };
  }

  if (typeof dialog.showOpenDialogSync === 'function') {
    const original = dialog.showOpenDialogSync;
    dialog.showOpenDialogSync = function (...rawArgs) {
      const { args, options } = patchedArgs(rawArgs);
      const result = original.apply(this, args);
      if (result) rememberOpen(result, options);
      return result;
    };
  }

  if (typeof dialog.showSaveDialogSync === 'function') {
    const original = dialog.showSaveDialogSync;
    dialog.showSaveDialogSync = function (...rawArgs) {
      const { args } = patchedArgs(rawArgs);
      const result = original.apply(this, args);
      if (result) remember(path.dirname(result));
      return result;
    };
  }

  Object.defineProperty(dialog, INSTALLED, { value: true });
  return true;
}

module.exports = { installDialogPathMemory };
