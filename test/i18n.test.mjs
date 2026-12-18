/* ============================================================
   词典完整性（i18n）
   ------------------------------------------------------------
   词典是「一行一个 key、51 段用 | 分隔」。这种格式的失效方式很安静：
   少一段就是后面所有语言错位一格（界面上看着像"翻译错了"），
   多一段就是最后几门语言拿不到词。肉眼看不出来，所以这里逐行核对。

   另外两条同样是"看不出来"的：
     · HTML 里写了一个词典里没有的 key → 界面上直接显示 key 本身；
     · 译文里的 {name} 少了 → 那句提示永远少一个名字。
   ============================================================ */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { I18N_LANGS, I18N_RAW } from '../src/shared/i18n-dict.js';
import { normalizeLang, isRtl, tCount, useLang } from '../src/shared/i18n.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DICT = path.join(ROOT, 'src', 'shared', 'i18n-dict.js');

const LANGS = I18N_LANGS.map(([code]) => code);
const WANT = LANGS.length;

/* 这些 key 的某些语言段**允许**为空：译文就是一个空后缀。
   header.inSuffix 是「正在 [容器0] 中」里的那个「中」——
   英文没有对应后缀，空字符串才是正确的译文。 */
const ALLOW_EMPTY = new Set(['header.inSuffix']);

const PAGES = [
  'src/popup/popup.html',
  'src/sidepanel/sidepanel.html',
  'src/options/options.html'
];

const I18N_ATTR =
  /data-i18n(?:-html|-title|-aria|-placeholder|-alt)?="([a-z][A-Za-z0-9]*\.[A-Za-z0-9]+)"/g;

/** 一段译文里的占位符名字（排序后比较，占位符顺序不同不算错）。 */
function placeholders(text) {
  return [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
}

test('语言清单：51 门，代码唯一，名字用该语言自己的写法', () => {
  assert.equal(WANT, 51, '语言数必须与 keyword-masker / crispip 一致（51 门）');
  assert.equal(new Set(LANGS).size, WANT, '语言代码不能重复');
  for (const [code, name] of I18N_LANGS) {
    /* 两字母（zh）或三字母（fil）都合法 */
    assert.match(code, /^[a-z]{2,3}(-[A-Za-z0-9]{2,4})?$/, `${code} 不像一个语言代码`);
    assert.ok(name && name.trim(), `${code} 的显示名是空的`);
  }
  /* 第一列必须是英文：它是所有回退的终点 */
  assert.equal(LANGS[0], 'en');
  assert.equal(I18N_LANGS[0][1], 'English');
});

test('每行正好 51 段，且没有空段', () => {
  const bad = [];
  for (const [key, row] of Object.entries(I18N_RAW)) {
    const segs = String(row).split('|');
    if (segs.length !== WANT) {
      bad.push(`${key}: ${segs.length} 段，应为 ${WANT}`);
      continue;
    }
    if (ALLOW_EMPTY.has(key)) continue;
    segs.forEach((seg, i) => {
      if (!seg.trim()) bad.push(`${key}[${LANGS[i]}] 是空的`);
    });
  }
  assert.deepEqual(bad, [], `词典里有 ${bad.length} 处段数/空段问题`);
});

test('占位符在每一门语言里都齐全', () => {
  const bad = [];
  for (const [key, row] of Object.entries(I18N_RAW)) {
    const segs = String(row).split('|');
    if (segs.length !== WANT) continue; // 上一组测试已经报过了
    const want = placeholders(segs[0]);
    segs.forEach((seg, i) => {
      if (placeholders(seg) !== want) {
        bad.push(`${key}[${LANGS[i]}]: 占位符是 {${placeholders(seg)}}，英文是 {${want}}`);
      }
    });
  }
  assert.deepEqual(bad, [], `有 ${bad.length} 处占位符对不上`);
});

test('key 名不重复、格式统一', () => {
  const src = fs.readFileSync(DICT, 'utf8');
  const seen = new Map();
  const dup = [];
  for (const m of src.matchAll(/^ {2}'([a-z][A-Za-z0-9]*\.[A-Za-z0-9]+)':/gm)) {
    const key = m[1];
    if (seen.has(key)) dup.push(key);
    seen.set(key, true);
  }
  assert.deepEqual(dup, [], '同一个 key 写了两次（后一条会静默覆盖前一条）');

  const bad = Object.keys(I18N_RAW).filter((k) => !/^[a-z][A-Za-z0-9]*\.[A-Za-z0-9]+$/.test(k));
  assert.deepEqual(bad, [], 'key 必须是 ns.name 的形式');
});

test('品牌词不翻译：51 段完全一致', () => {
  for (const key of ['app.name']) {
    const segs = String(I18N_RAW[key]).split('|');
    assert.equal(new Set(segs).size, 1, `${key} 在 51 门语言里必须一模一样`);
    assert.equal(segs[0], 'CrispLogin');
  }
});

test('页面里引用的每个 key 都在词典里', () => {
  const missing = [];
  for (const rel of PAGES) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const html = fs.readFileSync(abs, 'utf8');
    for (const m of html.matchAll(I18N_ATTR)) {
      if (!(m[1] in I18N_RAW)) missing.push(`${rel}: ${m[1]}`);
    }
  }
  assert.deepEqual(missing, [], '这些 key 不在词典里，界面会直接显示 key 本身');
});

test('页面里带占位符的 key 必须给 data-i18n-args', () => {
  /*
   * 译文里有 `{n}` 而标签上没写 `data-i18n-args` 时，`t()` 没有值可填 ——
   * 界面上直接显示「免费版：{c} 个自定义容器」，而这条**不会报错**。
   * 已经踩过一次（lim.free）。
   */
  const bad = [];
  const ATTR_ARGS = /data-i18n(?:-html|-title|-aria|-placeholder|-alt)?="([a-z][A-Za-z0-9]*\.[A-Za-z0-9]+)"([^>]*)/g;
  for (const rel of PAGES) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const html = fs.readFileSync(abs, 'utf8');
    for (const m of html.matchAll(ATTR_ARGS)) {
      const row = I18N_RAW[m[1]];
      if (!row) continue; // 上一组测试已经报过"key 不在词典里"
      const en = String(row).split('|')[0];
      if (/\{\w+\}/.test(en) && !/data-i18n-args/.test(m[2])) bad.push(`${rel}: ${m[1]}`);
    }
  }
  assert.deepEqual(bad, [], '这些 key 带占位符却没给值，界面上会露出 {xxx}');
});

test('应用店简介不超过 Chrome 的 132 字符上限', () => {
  const segs = String(I18N_RAW['app.desc']).split('|');
  const over = segs
    .map((s, i) => [LANGS[i], s.length])
    .filter(([, n]) => n > 132)
    .map(([code, n]) => `${code}:${n}`);
  assert.deepEqual(over, [], '简介超长（应用店会拒收）');
});

test('数量文案：复数那条配一条单数版，tCount 只在 n === 1 时换词形', () => {
  /*
   * 约定：`xxxCount` 的复数版配一条 `xxxCountOne`。
   * 没配的后果就是英文（默认语言）里出现 `1 tabs` —— 界面上不报错，
   * 只是看着不像人写的。
   *
   * `sess.moreCount` 是例外：它是「More (3)」这种纯计数的展开按钮，
   * 里面没有名词，也就没有单复数可言。
   */
  const BARE_COUNT = new Set(['sess.moreCount']);
  const paired = Object.keys(I18N_RAW).filter(
    (k) => k.endsWith('Count') && !k.endsWith('CountOne') && !BARE_COUNT.has(k)
  );
  assert.ok(paired.length, '一条数量文案都没配，这条测试就白跑了');

  const bad = [];
  for (const key of paired) {
    const one = I18N_RAW[`${key}One`];
    if (!one) {
      bad.push(`${key} 缺单数版 ${key}One`);
      continue;
    }
    /* 单数版也要 51 段、占位符一致 —— 否则换到单数就丢 {n} 或少一门语言 */
    const oneSegs = String(one).split('|');
    const manySegs = String(I18N_RAW[key]).split('|');
    if (oneSegs.length !== WANT) bad.push(`${key}One 有 ${oneSegs.length} 段`);
    if (placeholders(oneSegs[0]) !== placeholders(manySegs[0])) {
      bad.push(`${key}One 的占位符与 ${key} 不一致`);
    }
  }
  assert.deepEqual(bad, [], '单数/复数没有成对');

  useLang('en');
  assert.equal(tCount('sess.tabCount', 1), '1 tab');
  assert.equal(tCount('sess.tabCount', 0), '0 tabs', '0 在英语里走复数');
  assert.equal(tCount('sess.tabCount', 3), '3 tabs');
  /* 没有单数版的 key 照旧：tCount 只是 t 的转发，不能炸 */
  assert.equal(tCount('common.count', 1), '1');

  useLang('zh-CN');
  assert.equal(tCount('sess.tabCount', 1), '1 个标签页', '中文不分单复数');
});

test('语言识别：常见写法都归到清单里的某一门', () => {
  const cases = {
    'zh-CN': 'zh-CN',
    'zh-Hans-CN': 'zh-CN',
    zh: 'zh-CN',
    'zh-TW': 'zh-TW',
    'zh-Hant-TW': 'zh-TW',
    'zh-HK': 'zh-TW',
    'pt-BR': 'pt-BR',
    pt: 'pt-BR',
    'pt-PT': 'pt-PT',
    'pt-AO': 'pt-PT',
    'es-ES': 'es',
    es: 'es',
    'es-MX': 'es-419',
    'es-AR': 'es-419',
    no: 'nb',
    'no-NO': 'nb',
    nb: 'nb',
    tl: 'fil',
    fil: 'fil',
    in: 'id',
    id: 'id',
    iw: 'he',
    he: 'he',
    'en-US': 'en',
    'ja-JP': 'ja',
    'de-DE': 'de'
  };
  for (const [tag, want] of Object.entries(cases)) {
    assert.equal(normalizeLang(tag), want, `${tag} 应该归到 ${want}`);
  }
  /* 认不出来的返回空串（调用方据此回退到英文） */
  assert.equal(normalizeLang('xx-YY'), '');
  assert.equal(normalizeLang(''), '');
});

test('从右往左的三门语言被标出来了', () => {
  assert.deepEqual(
    LANGS.filter((c) => isRtl(c)),
    ['ar', 'fa', 'he']
  );
});
