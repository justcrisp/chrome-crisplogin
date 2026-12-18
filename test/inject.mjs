/**
 * test/inject.mjs —— 按占位符渲染一遍源码再载入（最小版的 build.mjs）
 *
 * 为什么不能直接 import 源码：源码里的 `__CG_SITE_URL__` 只是一个**普通字符串
 * 字面量**，`footerLinks()` 会正确地判定"没配"并返回空数组。要验"配了之后
 * 会怎么样"，只能把注入这一步真的跑一遍。
 *
 * 为什么不直接跑 build.mjs：它是全量打包（几秒、要写 dist、要 terser），
 * 拿来测一个纯函数太贵；而且产物是压缩过的，断言只能对着混淆后的代码猜。
 * 所以这里只做注入这一段，逻辑与 tools/lib/config.mjs 的 renderEntry 同构。
 *
 * 每次写到不同的临时目录，所以不会命中 ESM 的模块缓存（同一个路径 import
 * 两次拿到的是同一个实例，注入就测不出来了）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** 与 config.mjs 的 escapeJsSingle 同构：源码自己带引号，这里只转义内容。 */
export function escapeJsSingle(s) {
  return String(s)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

/**
 * @param {string} sourcePath  要载入的源码文件（绝对路径）
 * @param {Record<string, {kind: 'jsstr'|'json'|'text', value: any}>} placeholders
 * @returns {Promise<any>} 该模块的命名空间
 */
export async function loadInjected(sourcePath, placeholders) {
  let src = fs.readFileSync(sourcePath, 'utf8');
  const missing = [];
  src = src.replace(/__(CG_[A-Z0-9_]+)__/g, (match, name) => {
    const entry = placeholders[name];
    if (!entry) {
      missing.push(name);
      return match;
    }
    if (entry.kind === 'json') return JSON.stringify(entry.value);
    if (entry.kind === 'jsstr') return escapeJsSingle(entry.value);
    return String(entry.value);
  });
  if (missing.length) throw new Error(`未提供占位符：${missing.map((n) => '__' + n + '__').join(', ')}`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-inject-'));
  const file = path.join(dir, path.basename(sourcePath));
  fs.writeFileSync(file, src);
  return import(pathToFileURL(file).href);
}

/** 只替换一部分，剩下的留着 —— 用来验「源码状态」（没打包）下的行为。 */
export async function loadVerbatim(sourcePath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-verbatim-'));
  const file = path.join(dir, path.basename(sourcePath));
  fs.copyFileSync(sourcePath, file);
  return import(pathToFileURL(file).href);
}
