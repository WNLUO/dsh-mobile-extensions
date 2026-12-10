#!/usr/bin/env node
/**
 * 扩展包本地自检：只查机械条件，不联网、不装依赖、不改文件。
 *
 *   node scripts/validate-extension.mjs <扩展目录>
 *
 * 逐条打印结果，全过退 0，有任何一项不过退 1。
 */

import fs from 'node:fs';
import path from 'node:path';

const LIMITS = {
  files: 400,
  fileBytes: 8 * 1024 * 1024,
  totalBytes: 20 * 1024 * 1024,
};
const API_VERSION = '1';

function log(line) {
  process.stdout.write(`${line}\n`);
}

function pass(message) {
  log(`  ✔ ${message}`);
}

function fail(message) {
  errors += 1;
  log(`  ✘ ${message}`);
}

function note(message) {
  warnings += 1;
  log(`  ! ${message}`);
}

function humanBytes(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function listFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(abs));
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

/** 绝对 URL / 协议相对 / 锚点不是「包内相对路径」，不做目录内校验。 */
function isExternalRef(value) {
  return /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//') || value.startsWith('#');
}

/** 相对路径 resolve 之后必须还在这个目录里。 */
function staysInside(root, relative) {
  const resolved = path.resolve(root, relative);
  return resolved === root || resolved.startsWith(root + path.sep);
}

let errors = 0;
let warnings = 0;

const target = process.argv[2];
if (!target || process.argv.length > 3) {
  log('用法：node scripts/validate-extension.mjs <扩展目录>');
  process.exit(1);
}

const root = path.resolve(target);
log(`扩展自检：${root}`);

if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
  log('  ✘ 目录不存在');
  log('结果：未通过');
  process.exit(1);
}

// 1. manifest.json 能解析
let manifest = null;
const manifestPath = path.join(root, 'manifest.json');
if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
  fail('缺 manifest.json');
} else {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail('manifest.json 顶层必须是对象');
    } else {
      manifest = parsed;
      pass('manifest.json 能解析');
    }
  } catch (error) {
    fail(`manifest.json 解析失败：${error.message}`);
  }
}

// 2. apiVersion 合法（当前唯一的接口版本）
if (manifest) {
  const version = manifest.apiVersion;
  if (typeof version !== 'string' || version.trim() === '') {
    fail('apiVersion 必须是非空字符串');
  } else if (version !== API_VERSION) {
    fail(`apiVersion "${version}" 与当前接口版本 ${API_VERSION} 不一致，App 会标成需要更新`);
  } else {
    pass(`apiVersion "${version}" 合法`);
  }
}

// 3. 入口 index.html 存在
const entryPath = path.join(root, 'index.html');
const hasEntry = fs.existsSync(entryPath) && fs.statSync(entryPath).isFile();
if (hasEntry) {
  pass('入口 index.html 存在');
} else {
  fail('缺入口 index.html');
}

// 4. 文件数 / 单文件 / 整包大小
const files = listFiles(root);
let totalBytes = 0;
let largest = { size: -1, relative: '' };
for (const file of files) {
  const size = fs.statSync(file).size;
  totalBytes += size;
  if (size > largest.size) largest = { size, relative: path.relative(root, file) };
}
if (files.length > LIMITS.files) {
  fail(`文件数 ${files.length} 超过 ${LIMITS.files}`);
} else {
  pass(`文件数 ${files.length}/${LIMITS.files}`);
}
if (largest.size > LIMITS.fileBytes) {
  fail(`单文件 ${largest.relative} ${humanBytes(largest.size)} 超过 8 MB`);
} else {
  pass(`单文件最大 ${humanBytes(Math.max(0, largest.size))}（${largest.relative || '—'}）/8 MB`);
}
if (totalBytes > LIMITS.totalBytes) {
  fail(`整包 ${humanBytes(totalBytes)} 超过 20 MB`);
} else {
  pass(`整包 ${humanBytes(totalBytes)}/20 MB`);
}

// 5. 相对路径不外逃（清单里的路径格 + index.html 的 src/href）
const escaping = [];
if (manifest) {
  for (const key of ['main', 'icon']) {
    const value = manifest[key];
    if (typeof value === 'string' && value && !isExternalRef(value) && !staysInside(root, value)) {
      escaping.push(`manifest.${key} = ${value}`);
    }
  }
  const entryIcon = manifest.entry && manifest.entry.icon;
  if (typeof entryIcon === 'string' && entryIcon && !isExternalRef(entryIcon) && !staysInside(root, entryIcon)) {
    escaping.push(`manifest.entry.icon = ${entryIcon}`);
  }
}
if (hasEntry) {
  const html = fs.readFileSync(entryPath, 'utf8');
  const refs = /(?:src|href)\s*=\s*(["'])(.*?)\1/gi;
  let match = refs.exec(html);
  while (match) {
    const value = match[2].trim();
    if (value && !isExternalRef(value) && !value.startsWith('/') && !staysInside(root, value)) {
      escaping.push(`index.html ${match[0]}`);
    }
    match = refs.exec(html);
  }
}
if (escaping.length) {
  fail(`相对路径越出扩展目录：${escaping.slice(0, 5).join('；')}`);
} else {
  pass('相对路径都在扩展目录内');
}

// 6. toolbar 形状：每项 id / label / icon，最多 4 项
if (!manifest) {
  log('  - toolbar：跳过（manifest 未解析）');
} else if (manifest.toolbar === undefined || manifest.toolbar === null) {
  pass('toolbar 未声明');
} else if (!Array.isArray(manifest.toolbar)) {
  fail('toolbar 必须是数组');
} else if (manifest.toolbar.length > 4) {
  fail(`toolbar 有 ${manifest.toolbar.length} 项，最多 4 项`);
} else {
  const problems = [];
  manifest.toolbar.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      problems.push(`第 ${index + 1} 项不是对象`);
      return;
    }
    for (const key of ['id', 'label', 'icon']) {
      if (typeof item[key] !== 'string' || item[key].trim() === '') {
        problems.push(`第 ${index + 1} 项 ${key} 必须是非空字符串`);
      }
    }
  });
  if (problems.length) fail(`toolbar 形状不合法：${problems.join('；')}`);
  else pass(`toolbar ${manifest.toolbar.length} 项，形状合法`);
}

if (manifest && typeof manifest.main === 'string' && manifest.main !== 'index.html') {
  note('main 写了也不读，入口仍是 index.html');
}

log(errors ? `结果：未通过（${errors} 项错误${warnings ? `，${warnings} 项提示` : ''}）`
  : `结果：通过${warnings ? `（${warnings} 项提示）` : ''}`);
process.exit(errors ? 1 : 0);
