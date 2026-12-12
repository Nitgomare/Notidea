'use strict';
// 数据目录解析：优先环境变量，其次用户级指针文件，最后使用平台默认目录。
// 指针文件放在 %APPDATA%\notidea\data-dir.txt，和安装目录分开，重装/升级不会动它。
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_DIR = path.join(__dirname, '..');

function configDir() {
  const base = process.env.APPDATA || path.join(os.homedir(), '.config');
  return path.join(base, 'notidea');
}

function configFile() {
  return path.join(configDir(), 'data-dir.txt');
}

function readPointer() {
  try {
    const f = configFile();
    if (!fs.existsSync(f)) return '';
    const s = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '').trim();
    return s || '';
  } catch (e) {
    return '';
  }
}

function defaultDir() {
  if (process.env.NOTIDEA_TEST_DIR) return path.resolve(process.env.NOTIDEA_TEST_DIR, 'data');
  return require('./platform').defaultDataDir(process.platform, os.homedir(), APP_DIR);
}

function resolve() {
  if (process.env.NOTIDEA_TEST_DIR) return defaultDir();
  const env = String(process.env.NOTIDEA_DATA_DIR || '').trim();
  if (env) return path.resolve(env);
  const p = readPointer();
  if (p) {
    try {
      if (fs.existsSync(p)) return path.resolve(p);
    } catch (e) { /* 路径无效就回落 */ }
  }
  return defaultDir();
}

function setPointer(dir) {
  const target = path.resolve(String(dir || '').trim());
  if (!target) throw new Error('路径为空');
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(configDir(), { recursive: true });
  fs.writeFileSync(configFile(), target, 'utf8');
  return target;
}

function clearPointer() {
  try {
    const f = configFile();
    if (fs.existsSync(f)) fs.unlinkSync(f);
  } catch (e) { /* 忽略 */ }
}

const DATA_DIR = resolve();
fs.mkdirSync(DATA_DIR, { recursive: true });

// 首次打开旧数据目录时按表结构识别 1.x 笔记库，保留原库和日志。
function migrateLegacyDatabase(dir) {
  const fresh = path.join(dir, 'notidea.db');
  if (fs.existsSync(fresh)) return;
  const candidates = fs.readdirSync(dir, { withFileTypes: true })
    .filter(f => f.isFile() && /\.db$/i.test(f.name))
    .map(f => path.join(dir, f.name));
  if (!candidates.length) return;
  const { DatabaseSync } = require('node:sqlite');
  const matches = candidates.filter(file => {
    let old;
    try {
      old = new DatabaseSync(file, { readOnly: true });
      const columns = old.prepare('PRAGMA table_info(memos)').all().map(c => c.name);
      return ['id', 'slug', 'content', 'created_at', 'updated_at', 'pinned', 'source'].every(c => columns.includes(c))
        && old.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('tags','memo_tags')").get().n === 2;
    } catch { return false; }
    finally { old?.close(); }
  });
  if (matches.length > 1) throw new Error('目录中有多个旧版笔记库，请单独指定要迁移的数据库目录。');
  if (!matches.length) return;
  const old = new DatabaseSync(matches[0], { readOnly: true });
  const temp = fresh + '.' + process.pid + '.tmp';
  try {
    old.prepare('VACUUM INTO ?').run(temp);
    fs.copyFileSync(temp, fresh, fs.constants.COPYFILE_EXCL);
  } finally {
    old.close();
    fs.rmSync(temp, { force: true });
  }
}
migrateLegacyDatabase(DATA_DIR);

module.exports = {
  APP_DIR,
  DATA_DIR,
  DB_FILE: path.join(DATA_DIR, 'notidea.db'),
  FILES_DIR: path.join(DATA_DIR, 'files'),
  CONFIG_FILE: configFile(),
  DEFAULT_DIR: defaultDir(),
  ENV_DIR: String(process.env.NOTIDEA_DATA_DIR || '').trim(),
  readPointer,
  setPointer,
  clearPointer,
};
