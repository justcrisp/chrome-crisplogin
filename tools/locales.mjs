#!/usr/bin/env node
/**
 * CrispLogin · _locales 生成器
 *
 * 为什么需要它
 * ------------
 * 扩展里有两套「多语言」，职责完全不同，缺一不可：
 *
 *   1) 界面语言（src/shared/i18n.js + chrome.storage.sync 的 'language'）
 *      —— 用户能在设置里手动选、当场生效。Chrome 自带的 chrome.i18n 做不到这件事
 *         （它按**浏览器语言**决定，装完就定死了），所以界面文案自己带一份词典。
 *
 *   2) manifest 语言（_locales/<语言>/messages.json + chrome.i18n）
 *      —— 只有它能让 **chrome://extensions 里显示的名字、以及应用店页面** 跟着
 *         用户语言变。manifest 是静态文件，运行时没法改，所以必须走 Chrome 这一套。
 *
 * 真源只有一份：src/shared/i18n-dict.js 的 I18N_LANGS / I18N_RAW。
 * 本模块把它读出来，挑出 manifest 用得到的那几个 key，写成 _locales 下的
 * messages.json —— 加一门语言只需要改词典，这里不用动。
 *
 * 什么时候跑
 * ----------
 * 打包时由 tools/build.mjs 调用（_locales 是**产物**，源码目录里不留），
 * 也可以单独跑来看结果：
 *
 *   node tools/locales.mjs                 # 只打印将要写出的内容
 *   node tools/locales.mjs --out /tmp/x    # 真的写到某个目录
 *
 * 几个必须守住的 Chrome 规则
 * --------------------------
 *   · 有 _locales 目录，manifest 就**必须**有 default_locale，否则扩展直接装不上；
 *   · default_locale 那一门必须**每个 key 都有值**（其它语言可以缺，会退回默认语言）；
 *   · 目录名用下划线，不是连字符：pt_BR / zh_CN / zh_TW（en / ja 这种没有地区后缀）；
 *   · 不认识的目录名会被 Chrome 直接忽略 —— 所以这里有一张显式的映射表，
 *     加语言时忘了补映射会在打包时报错，而不是静默地少一门语言。
 *
 * 与 keyword-masker 的差别：那边还要额外产出 i18n-page.js（content.js 按
 * all_frames 注入，整本词典太重）。CrispLogin 的内容脚本只有 UA / storage
 * 两个 shim，**没有界面文案**，所以不需要精简词典那一套。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/* ---------------- 语言代码 → Chrome 的 _locales 目录名 ----------------
   左边的 key 是 I18N_LANGS 用的代码，右边是 Chrome 认的目录名（地区后缀用下划线）。 */
export const CHROME_LOCALE_DIR = {
  en: 'en',
  ar: 'ar',
  bg: 'bg',
  bn: 'bn',
  ca: 'ca',
  cs: 'cs',
  da: 'da',
  de: 'de',
  el: 'el',
  es: 'es',
  'es-419': 'es_419',
  et: 'et',
  fa: 'fa',
  fi: 'fi',
  fil: 'fil',
  fr: 'fr',
  gu: 'gu',
  he: 'he',
  hi: 'hi',
  hr: 'hr',
  hu: 'hu',
  id: 'id',
  it: 'it',
  ja: 'ja',
  kn: 'kn',
  ko: 'ko',
  lt: 'lt',
  lv: 'lv',
  ml: 'ml',
  mr: 'mr',
  ms: 'ms',
  nb: 'nb',
  nl: 'nl',
  pl: 'pl',
  'pt-BR': 'pt_BR',
  'pt-PT': 'pt_PT',
  ro: 'ro',
  ru: 'ru',
  sk: 'sk',
  sl: 'sl',
  sr: 'sr',
  sv: 'sv',
  sw: 'sw',
  ta: 'ta',
  te: 'te',
  th: 'th',
  tr: 'tr',
  uk: 'uk',
  vi: 'vi',
  'zh-CN': 'zh_CN',
  'zh-TW': 'zh_TW'
};

/* manifest 里会用到的那几个 key —— 名字必须与 manifest.json 里的
   __MSG_extName__ / __MSG_extShortName__ / __MSG_extDescription__ 一一对应。
   i18nKey 指的是词典里的行。 */
export const MANIFEST_MESSAGES = [
  { name: 'extName', i18nKey: 'app.storeName', note: '扩展名（chrome://extensions、应用店标题、工具栏按钮提示）' },
  { name: 'extShortName', i18nKey: 'app.name', note: '短名（扩展菜单 / 安装对话框等窄处）' },
  { name: 'extDescription', i18nKey: 'app.desc', note: '扩展简介（chrome://extensions、应用店）' }
];

/* 真正写进 _locales/<语言>/messages.json 的全部 key。加一条就在这里挂上，
   忘了挂的表现是「打包成功、但代码里 getMessage 拿到空串」。 */
export const LOCALE_MESSAGES = [...MANIFEST_MESSAGES];

/* Chrome 应用店的长度上限，超了会拒收 —— 打包时提示一下，别等到上传才发现 */
const LIMITS = { extName: 75, extShortName: 12, extDescription: 132 };

/* ---------------- 读词典 ---------------- */

/** 动态 import 词典模块（它是 ESM，顶层只有声明，没有副作用）。 */
export async function readI18n(sourceDir) {
  const file = path.join(sourceDir, 'src', 'shared', 'i18n-dict.js');
  if (!fs.existsSync(file)) throw new Error(`找不到词典文件：${file}`);
  let mod;
  try {
    mod = await import(`file://${file}?t=${Date.now()}`);
  } catch (err) {
    throw new Error(`i18n-dict.js 载入失败：${err.message}`);
  }
  const langs = mod.I18N_LANGS;
  const raw = mod.I18N_RAW;
  if (!Array.isArray(langs) || !langs.length) throw new Error('i18n-dict.js 里没读到 I18N_LANGS');
  if (!raw || typeof raw !== 'object') throw new Error('i18n-dict.js 里没读到 I18N_RAW');
  return { langs, raw };
}

/* ---------------- 生成 messages ---------------- */

/** 返回 { '<chrome 目录名>': { extName: '…', extDescription: '…' } }。
 *  某一门语言缺 key 时**不静默跳过**：直接报错，否则发出去的包里
 *  那门语言会悄悄退回默认语言，谁也不会发现。 */
export function buildMessages(langs, raw) {
  const out = {};
  for (let index = 0; index < langs.length; index++) {
    const code = langs[index][0];
    const dir = CHROME_LOCALE_DIR[code];
    if (!dir) throw new Error(`语言 ${code} 没有对应的 _locales 目录名，请补 tools/locales.mjs 的 CHROME_LOCALE_DIR`);
    const table = {};
    for (const { name, i18nKey } of LOCALE_MESSAGES) {
      const row = raw[i18nKey];
      if (typeof row !== 'string') throw new Error(`i18n-dict.js 里缺 ${i18nKey}（${code} 的 ${name} 取不到值）`);
      const seg = String(row).split('|')[index];
      if (seg === undefined || !seg.trim()) {
        throw new Error(`i18n-dict.js 的 ${i18nKey} 在 ${code}（第 ${index + 1} 段）是空的`);
      }
      table[name] = seg.trim();
    }
    out[dir] = table;
  }
  return out;
}

/** 把 messages 转成 Chrome 要的 JSON 文本（带 description 便于翻译时对照）。 */
export function messagesJson(table) {
  const doc = {};
  for (const { name, note } of LOCALE_MESSAGES) {
    if (table[name] === undefined) continue;
    doc[name] = { message: table[name], description: note };
  }
  return JSON.stringify(doc, null, 2) + '\n';
}

/** 打包用：返回 [{ rel, text }]，rel 相对扩展根目录（如 _locales/zh_CN/messages.json）。 */
export async function localeFiles(sourceDir) {
  const { langs, raw } = await readI18n(sourceDir);
  const messages = buildMessages(langs, raw);
  const files = [];
  for (const dir of Object.keys(messages)) {
    files.push({ rel: `_locales/${dir}/messages.json`, text: messagesJson(messages[dir]) });
  }
  return files;
}

/** 长度检查（只警告不拦 —— 应用店的上限不挡本地加载）。 */
export function checkLimits(messages) {
  const warnings = [];
  for (const [dir, table] of Object.entries(messages)) {
    for (const [name, value] of Object.entries(table)) {
      const max = LIMITS[name];
      if (max && value.length > max) {
        warnings.push(`_locales/${dir}: ${name} 有 ${value.length} 字符，超过 ${max} 的上限`);
      }
    }
  }
  return warnings;
}

/* ---------------- 单独跑 ---------------- */

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
  const EXT_DIR = path.resolve(TOOL_DIR, '..');
  const outIdx = process.argv.indexOf('--out');
  const outDir = outIdx >= 0 ? path.resolve(process.argv[outIdx + 1] || '') : null;

  const { langs, raw } = await readI18n(EXT_DIR);
  const messages = buildMessages(langs, raw);
  const dirs = Object.keys(messages);

  process.stdout.write(`\n语言        ${langs.length} 门（i18n-dict.js 的 I18N_LANGS）\n`);
  process.stdout.write(`_locales    ${dirs.length} 个目录\n`);
  process.stdout.write(`每条消息    ${LOCALE_MESSAGES.length} 条（manifest）\n`);
  for (const { name, i18nKey } of LOCALE_MESSAGES) {
    process.stdout.write(`  · ${name}  ←  ${i18nKey}\n`);
  }
  const warn = checkLimits(messages);
  if (warn.length) {
    process.stdout.write('\n⚠ 长度警告\n');
    warn.forEach((w) => process.stdout.write(`  - ${w}\n`));
  }
  process.stdout.write(`\n默认语言（default_locale）en：\n${messagesJson(messages.en)}`);

  if (outDir) {
    for (const { rel, text } of await localeFiles(EXT_DIR)) {
      const abs = path.join(outDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text);
    }
    process.stdout.write(`\n✔ 已写出到 ${outDir}\n`);
  } else {
    process.stdout.write('\n（加 --out <目录> 可以真的写出来）\n');
  }
}
