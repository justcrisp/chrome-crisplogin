#!/usr/bin/env node
/**
 * 把 { key: [51 段译文] } 的 JSON 并进 i18n-dict.js。
 *
 * 为什么要有它：词典是一行一个 key、51 段用 | 分隔。手写这一行有两个必错点 ——
 *   1. 数不准段数（少一段就是后面所有语言错位一格，界面看着"翻译错了"）；
 *   2. 引号/反斜杠要自己转义（法语的 l'instant 一不留神就把字符串截断）。
 * 所以译文以**纯文本数组**传进来，段数和转义都由这里负责。
 *
 *   node tools/dict-set.mjs /tmp/pack.json          # 并入（覆盖同名的 key）
 *   node tools/dict-set.mjs /tmp/pack.json --dry-run
 *
 * JSON 里每个 key 必须是 51 项；段里不能有 | 。已经存在的 key 会被整行替换。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const DICT = path.resolve(TOOL_DIR, '..', 'src', 'shared', 'i18n-dict.js');

/** 段里的这些字符会破坏单引号字符串，统一在这里转义。 */
function quote(text) {
  return `'${String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

async function main() {
  const file = process.argv[2];
  const dry = process.argv.includes('--dry-run');
  if (!file) {
    console.error('用法：node tools/dict-set.mjs <pack.json> [--dry-run]');
    process.exit(2);
  }

  const { I18N_LANGS } = await import(DICT);
  const want = I18N_LANGS.length;
  const pack = JSON.parse(fs.readFileSync(file, 'utf8'));

  /* 先整体校验，一条不合格就一条都不写 —— 免得留下"半新半旧"的词典 */
  const problems = [];
  for (const [key, segs] of Object.entries(pack)) {
    if (!/^[a-z][A-Za-z0-9]*\.[A-Za-z0-9]+$/.test(key)) problems.push(`${key}: key 不像 ns.name`);
    if (!Array.isArray(segs)) { problems.push(`${key}: 不是数组`); continue; }
    if (segs.length !== want) problems.push(`${key}: ${segs.length} 段，应为 ${want}`);
    segs.forEach((s, i) => {
      if (typeof s !== 'string') problems.push(`${key}[${i}]: 不是字符串`);
      else if (s.includes('|')) problems.push(`${key}[${i}]: 含 | （会切坏段落）`);
    });
  }
  if (problems.length) {
    console.error('✗ 不写入：\n  ' + problems.join('\n  '));
    process.exit(1);
  }

  let src = fs.readFileSync(DICT, 'utf8');
  let added = 0;
  let replaced = 0;

  for (const [key, segs] of Object.entries(pack)) {
    const line = `  ${quote(key)}: ${quote(segs.join('|'))},`;
    /* 已有同名 key：整行替换（行首两个空格 + 引号包住的 key） */
    const re = new RegExp(`^  ${quote(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: .*,$`, 'm');
    if (re.test(src)) {
      src = src.replace(re, line);
      replaced++;
    } else {
      /* 新 key：插在收尾的 }; 之前，保持文件末尾结构不变 */
      const end = src.lastIndexOf('\n};');
      if (end === -1) throw new Error('i18n-dict.js 里找不到收尾的 };');
      src = `${src.slice(0, end)}\n${line}${src.slice(end)}`;
      added++;
    }
  }

  if (dry) {
    console.log(`（dry-run）新增 ${added}、替换 ${replaced}，未写入`);
    return;
  }
  fs.writeFileSync(DICT, src);
  console.log(`✓ 新增 ${added}、替换 ${replaced}（共 ${Object.keys(pack).length} 条）`);
}

main();
