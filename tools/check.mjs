#!/usr/bin/env node
/**
 * 静态一致性检查。
 *
 * 分两段：
 *   1. 每个 JS 文件过一遍 `node --check` —— 解析不过，后面全是白说；
 *   2. 再查那些 `node --check` 查不出来、单元测试也测不到，但一装上扩展就白屏的：
 *      - manifest 指向的文件不存在
 *      - HTML 里引用了不存在的 css/js
 *      - import 路径写错
 *      - JS 里 $('xxx') 引用了 HTML 中不存在的 id
 *      - HTML 里 id 重复（getElementById 只返回第一个，另一个会被静默忽略）
 *
 * 最后一条是真出过的 bug：给 section 加了 id="domains"，和表格容器的 id 撞了，
 * 结果渲染表格时把整个 section 的 innerHTML 清空，连带把计数徽标一起删掉。
 *
 * 语法那段也是补出来的：三个页面脚本没有任何测试会 import，
 * 批量改名时把 `: ''` 改成 `: ,`，201 条测试全绿，侧边栏整个打不开。
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const problems = [];

const rel = (p) => path.relative(ROOT, p);

function checkFile(p, why) {
  if (!existsSync(path.join(ROOT, p))) problems.push(`文件不存在：${p}${why ? `（${why}）` : ''}`);
}

/* ---------------------------------------------------------------- manifest */

const manifest = JSON.parse(readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
checkFile(manifest.background.service_worker, 'background');
checkFile(manifest.action.default_popup, 'popup');
checkFile(manifest.options_page, 'options');
if (manifest.side_panel && manifest.side_panel.default_path) {
  checkFile(manifest.side_panel.default_path, 'side panel');
}
for (const p of Object.values(manifest.icons || {})) checkFile(p, 'icons');
for (const p of Object.values(manifest.action.default_icon || {})) checkFile(p, 'action icon');
for (const cs of manifest.content_scripts || []) {
  for (const p of cs.js || []) checkFile(p, 'content script');
  for (const p of cs.css || []) checkFile(p, 'content css');
}

/* -------------------------------------------------------------------- html */

const PAGES = [
  'src/popup/popup.html',
  'src/options/options.html',
  'src/sidepanel/sidepanel.html',
];

for (const page of PAGES) {
  const html = readFileSync(path.join(ROOT, page), 'utf8');
  const dir = path.dirname(path.join(ROOT, page));

  for (const m of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    const ref = m[1];
    if (/^(https?:|data:|#|mailto:)/.test(ref)) continue;
    const abs = path.resolve(dir, ref.split('#')[0]);
    if (!existsSync(abs)) problems.push(`${page} 引用了不存在的文件：${ref}`);
  }

  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) problems.push(`${page} 里 id 重复："${id}"`);
    seen.add(id);
  }
}

/* ---------------------------------------------------------------------- js */

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(js|mjs)$/.test(name)) out.push(p);
  }
  return out;
}

const jsFiles = [...walk(path.join(ROOT, 'src')), ...walk(path.join(ROOT, 'test')), ...walk(path.join(ROOT, 'tools'))];

for (const file of jsFiles) {
  const src = readFileSync(file, 'utf8');

  for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
    const abs = path.resolve(path.dirname(file), m[1]);
    if (!existsSync(abs)) problems.push(`${rel(file)} 的 import 不存在：${m[1]}`);
  }
}

/* ------------------------------------------------------- 每个文件都得能解析 */

/**
 * 语法错误必须在这一步拦住。
 *
 * 三个页面脚本（popup / sidepanel / options）**没有任何单元测试会 import 它们** ——
 * 它们只被 HTML 的 `<script type="module">` 加载。所以里面少一个引号、多一个逗号，
 * `npm test` 照样全绿，直到真的把面板打开才白屏。
 *
 * 真出过一次：批量改名时 `current ? current.id : ''` 被替换成了
 * `current ? current.id : ,`，测试 201 条全过，侧边栏整个打不开。
 *
 * 用 `node --check` 而不是自己写正则：它就是 V8 的解析器，
 * 判断"能不能跑"和 Chrome 一致，不需要维护第二套语法知识。
 */
for (const file of jsFiles) {
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (r.status === 0) continue;
  // 只留 V8 那句 "SyntaxError: ..." 和它指的源码行，完整堆栈在这里没用
  const lines = String(r.stderr || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const at = lines.findIndex((s) => /^\^+$/.test(s));
  const msg = lines.find((s) => /Error/.test(s)) || '无法解析';
  const src = at > 0 ? `（${lines[at - 1]}）` : '';
  problems.push(`${rel(file)} 有语法错误：${msg}${src}`);
}

/* --------------------------------------------- $('id') 必须能在对应 html 里找到 */

const PAIRS = [
  ['src/popup/popup.js', 'src/popup/popup.html'],
  ['src/options/options.js', 'src/options/options.html'],
  ['src/sidepanel/sidepanel.js', 'src/sidepanel/sidepanel.html'],
];

for (const [js, html] of PAIRS) {
  const code = readFileSync(path.join(ROOT, js), 'utf8');
  const ids = new Set([...readFileSync(path.join(ROOT, html), 'utf8').matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const used = new Set([...code.matchAll(/\$\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]));
  for (const id of used) {
    if (!ids.has(id)) problems.push(`${js} 引用了 ${html} 里不存在的 id："${id}"`);
  }
}

/* ------------------------------------------------------------------ report */

if (problems.length) {
  console.error(`静态检查失败：${problems.length} 处\n`);
  for (const p of problems) console.error(`  ✗ ${p}`);
  process.exit(1);
}
console.log(
  `静态检查通过：${jsFiles.length} 个 JS 文件语法正确；manifest / ${PAGES.length} 个页面的引用与 id 全部命中`
);
