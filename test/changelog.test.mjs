/* ============================================================
   更新日志（对外文档）
   ------------------------------------------------------------
   这份测试守的不是"数据格式对不对"，而是**这份文档还能不能给用户看**。
   四条红线，每一条都对应一类真出过的问题：

     1. 黑名单：授权 / 订阅、商务、营销、内部工程 —— 写进去的东西
        过两个月就变成"用户读了也不知道自己能得到什么"的段落；
     2. 句子完整性：一条一句话、以句号结尾、有最小长度。
        半句话和「若干优化」是同一类问题：说了等于没说；
     3. 条数上限 6：超过就说明该汇总了，不然时间线会变成流水账；
     4. 版本号与 login.config.toml 一致：对不上的后果不是报错，
        而是**装上新版什么都不弹**（弹窗按版本号找记录）。

   英文黑名单必须按**整词**匹配：`store` 会误伤 stored，`seat` 会误伤 seats ——
   反过来，`seats` 这类复数也要单独列，`\bseat\b` 抓不到它。
   ============================================================ */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CHANGELOG,
  DIGEST_MAX,
  FALLBACK_LANG,
  announcementFor,
  changelogEntry,
  compareVersions,
  dateText,
  digestOf,
  groupsOf,
  latestRelease,
  noteCount,
  renderEntry,
  summaryOf,
  versionParts,
} from '../src/shared/changelog.js';
import { parseToml } from '../tools/lib/toml.mjs';
import { resolveConfigPath } from '../tools/lib/config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

/* ------------------------------------------------------------------ *
 * 口径：不许出现的词
 * ------------------------------------------------------------------ */

/**
 * 中文按**子串**匹配（中文没有词边界可言），英文按**整词**匹配。
 *
 * 英文那几个是刻意列全的：`licence/license` 两种拼法、`activate/activation`、
 * 单复数各一条。漏一个的表现是"测试全绿、页面上写着 seat"。
 */
const BANNED_ZH = [
  // 授权与订阅
  '授权', '激活', '过期', '吊销', '订阅', '席位', '设备绑定', '解绑', '续费', '试用',
  // 商务
  '套餐', '定价', '折扣', '涨价', '退款', '分成', '渠道',
  // 营销
  '评价', '商店', '应用店', '截图', '更名', '推广', '优惠',
  // 内部工程
  '重构', '埋点', '构建脚本', '代码整理', '若干优化', '修复一些问题', '单元测试',
];

const BANNED_EN = [
  // 授权与订阅
  'licence', 'licences', 'license', 'licenses',
  'activate', 'activated', 'activation', 'activations',
  'subscription', 'subscriptions', 'subscribe', 'subscribed',
  'seat', 'seats', 'renewal', 'renew', 'trial',
  // 商务
  'plan', 'plans', 'pricing', 'price', 'prices', 'discount', 'refund', 'refunds',
  'coupon', 'revenue',
  // 营销
  'review', 'reviews', 'store', 'stores', 'screenshot', 'screenshots',
  'rebrand', 'rebranding', 'campaign',
  // 内部工程
  'refactor', 'refactored', 'refactoring', 'telemetry', 'analytics',
  'unit test', 'unit tests', 'build script', 'build scripts',
];

/** 英文整词匹配：`\bstore\b` 不会命中 stored / storefront */
function englishHits(text) {
  const hits = [];
  for (const word of BANNED_EN) {
    const re = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (re.test(text)) hits.push(word);
  }
  return hits;
}

function chineseHits(text) {
  return BANNED_ZH.filter((w) => text.includes(w));
}

/* 所有条目（含导语）摊平成 [{ where, lang, text }]，后面的用例都基于它 */
function allSentences() {
  const out = [];
  for (const entry of CHANGELOG) {
    const langs = new Set([
      ...Object.keys(entry.summary || {}),
      ...Object.keys(entry.notes || {}),
    ]);
    for (const lang of langs) {
      const summary = summaryOf(entry, lang);
      if (summary) out.push({ where: `${entry.version}/summary/${lang}`, lang, text: summary });
      for (const group of groupsOf(entry, lang)) {
        for (const item of group.items) {
          out.push({ where: `${entry.version}/${lang}`, lang, text: item });
        }
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 1. 黑名单
 * ------------------------------------------------------------------ */

test('黑名单：授权 / 商务 / 营销 / 内部工程，一个都不许出现', () => {
  const bad = [];
  for (const s of allSentences()) {
    const hits = s.lang.startsWith('zh') ? chineseHits(s.text) : englishHits(s.text);
    if (hits.length) bad.push(`${s.where}: ${hits.join(', ')} ← ${s.text.slice(0, 60)}`);
  }
  assert.deepEqual(bad, [], `更新日志里出现了不该给用户看的内容：\n${bad.join('\n')}`);
});

test('黑名单本身：整词匹配不误伤 stored / seats 这类词', () => {
  /* 这条不是在测文案，是在测**测试**：黑名单写成 `text.includes('store')`
     会把「stored」判成违规，写成 `\bseat\b` 又会漏掉「seats」。
     两种误判都会让人开始"绕过测试"，那比没有测试更糟。 */
  assert.deepEqual(englishHits('Cookies are stored on your device.'), [], 'stored 不该被 store 误伤');
  assert.deepEqual(englishHits('The page you came from stays reachable.'), []);
  assert.ok(englishHits('Two seats are in use.').includes('seats'), '复数形式必须单独列进黑名单');
  assert.ok(englishHits('Your licence key is ready.').includes('licence'));
  assert.ok(englishHits('The price went up.').includes('price'), 'price 必须是整词命中');
  assert.deepEqual(englishHits('A priceless feature.'), [], 'priceless 不该被 price 误伤');
});

/* ------------------------------------------------------------------ *
 * 2. 句子完整性
 * ------------------------------------------------------------------ */

/** 每门语言的「像一句话」最低门槛：中文一个字符顶英文好几个，不能共用一个数 */
function minLength(lang) {
  return lang.startsWith('zh') || lang === 'ja' ? 12 : 30;
}

function endsWithPeriod(lang, text) {
  return lang.startsWith('zh') || lang === 'ja' ? /。$/.test(text) : /\.$/.test(text);
}

test('每条都以句号结尾、长度够、不是「若干优化」那种废话', () => {
  const bad = [];
  for (const s of allSentences()) {
    const text = s.text.trim();
    if (text.length < minLength(s.lang)) bad.push(`${s.where}: 太短（${text.length}）「${text}」`);
    if (!endsWithPeriod(s.lang, text)) bad.push(`${s.where}: 不是以句号结尾「${text}」`);
    if (/^(同上|见上|同上条|same as above|see above)/i.test(text)) bad.push(`${s.where}: 用了「同上」`);
  }
  assert.deepEqual(bad, [], `句子不完整：\n${bad.join('\n')}`);
});

test('每版都有导语，且导语不是条目的复读', () => {
  for (const entry of CHANGELOG) {
    const summary = summaryOf(entry, FALLBACK_LANG);
    assert.ok(summary, `${entry.version} 缺 summary（弹窗顶部和时间线导语都要用它）`);
    assert.ok(summary.length >= 40, `${entry.version} 的 summary 太短，说不清「为什么值得升级」`);

    /* summary 讲「为什么值得升级」，条目讲「具体变了什么」——
       两处写同一句话，等于导语白占一行。 */
    const items = groupsOf(entry, FALLBACK_LANG).flatMap((g) => g.items);
    for (const item of items) {
      assert.notEqual(item.trim(), summary.trim(), `${entry.version}: 导语和某条正文一模一样`);
    }
  }
});

/* ------------------------------------------------------------------ *
 * 3. 条数上限
 * ------------------------------------------------------------------ */

test('每版不超过 6 条（多了就该汇总，不然是流水账）', () => {
  const over = CHANGELOG
    .map((e) => [e.version, noteCount(e)])
    .filter(([, n]) => n > 6)
    .map(([v, n]) => `${v}: ${n} 条`);
  assert.deepEqual(over, [], `这些版本条目超限，请合并同类项：\n${over.join('\n')}`);
});

test('每版至少一条，且各语言的分组结构一致（不许某门语言少一组）', () => {
  for (const entry of CHANGELOG) {
    const base = groupsOf(entry, FALLBACK_LANG);
    assert.ok(base.length >= 1, `${entry.version} 一条正文都没有`);
    assert.ok(base.every((g) => g.items.length >= 1), `${entry.version} 有空分组`);

    const shape = base.map((g) => g.items.length);
    for (const lang of Object.keys(entry.notes)) {
      const other = groupsOf(entry, lang).map((g) => g.items.length);
      assert.deepEqual(other, shape, `${entry.version}/${lang} 的分组条数与英文不一致（译文漏了一条？）`);
      for (const g of groupsOf(entry, lang)) {
        if (base.length > 1) assert.ok(g.label, `${entry.version}/${lang} 有分组没写 label`);
      }
    }
  }
});

test('同一版里不出现两条说同一件事的条目', () => {
  /* 「新增」和「改进」各说一遍同一件事是最常见的重复形态：
     读者读第二遍才发现是同一件事，信任感就是这么掉的。 */
  for (const entry of CHANGELOG) {
    const seen = new Map();
    for (const g of groupsOf(entry, FALLBACK_LANG)) {
      for (const item of g.items) {
        const key = item.slice(0, 24).toLowerCase();
        assert.ok(!seen.has(key), `${entry.version}: 两条正文开头重复「${item.slice(0, 40)}…」`);
        seen.set(key, true);
      }
    }
  }
});

/* ------------------------------------------------------------------ *
 * 4. 版本号与数据源一致
 * ------------------------------------------------------------------ */

function configVersion() {
  const cfg = parseToml(fs.readFileSync(resolveConfigPath(ROOT), 'utf8'));
  return String((cfg.app && cfg.app.version) || '');
}

test('最新一条的版本号 = login.config.toml 的 [app].version = manifest / package', () => {
  const want = configVersion();
  assert.ok(versionParts(want), `login.config.toml 的版本号不像点分数字：${want}`);

  const latest = latestRelease();
  assert.ok(latest, 'CHANGELOG 是空的');
  assert.equal(
    latest.version, want,
    `更新日志最新一版是 ${latest.version}，配置里是 ${want} —— ` +
    '弹窗按版本号找记录，对不上就什么都不弹（宁可什么都不弹，也别弹别的版本内容）'
  );

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, want, 'manifest.json 与配置漂了：node tools/build.mjs --sync-manifest');

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, want, 'package.json 与配置漂了');
});

test('版本号格式、日期格式、排序（新的在最上面）', () => {
  const seen = new Set();
  let prev = null;
  for (const entry of CHANGELOG) {
    assert.ok(versionParts(entry.version), `${entry.version} 不是 x.y.z`);
    assert.ok(!seen.has(entry.version), `版本号重复：${entry.version}`);
    seen.add(entry.version);

    assert.match(entry.date, /^\d{4}-\d{2}-\d{2}$/, `${entry.version} 的 date 不是 YYYY-MM-DD`);
    const d = new Date(`${entry.date}T00:00:00Z`);
    assert.ok(!Number.isNaN(d.getTime()), `${entry.version} 的日期不合法：${entry.date}`);
    assert.equal(d.toISOString().slice(0, 10), entry.date, `${entry.version} 的日期会被 Date 改写（2 月 30 号？）`);

    if (prev) {
      assert.equal(
        compareVersions(prev, entry.version), 1,
        `${prev} 应该比 ${entry.version} 新 —— 顺序反了会出现「新版本号之后又出了旧版本号」`
      );
    }
    prev = entry.version;
  }
});

test('查版本：有记录的返回那一条，没记录的返回 null', () => {
  assert.ok(changelogEntry(CHANGELOG[0].version));
  assert.equal(changelogEntry('9.9.9'), null);
  assert.equal(changelogEntry(''), null);
});

/* ------------------------------------------------------------------ *
 * 5. 弹不弹：四条规矩
 * ------------------------------------------------------------------ */

test('升级弹窗：只在「装过旧版 + 这次换了版本 + 新版本有记录」时弹', () => {
  const current = CHANGELOG[0].version;

  /* ① 版本变了、有记录 → 弹 */
  assert.equal(announcementFor(current, '0.9.0'), CHANGELOG[0], '升级到有记录的版本应该弹');

  /* ② 已经看过这一版 → 不弹 */
  assert.equal(announcementFor(current, current), null);

  /* ③ 第一次装（没有记录）→ 不弹：新用户没有参照物 */
  assert.equal(announcementFor(current, ''), null);
  assert.equal(announcementFor(current, undefined), null);

  /* ④ 当前版本号在更新日志里没有记录 → 不弹。
        这条是「版本号与发布号不一致」的兜底：宁可什么都不弹。 */
  assert.equal(announcementFor('9.9.9', '2.0.0'), null);

  /* ⑤ 用户装的是旧包（seen 比当前新）→ 不弹 */
  assert.equal(announcementFor('2.0.0', '9.9.9'), null);
});

/* ------------------------------------------------------------------ *
 * 6. 取词与渲染
 * ------------------------------------------------------------------ */

test('缺译文回落英文，不拿简体顶繁体', () => {
  const entry = CHANGELOG[0];
  assert.equal(summaryOf(entry, 'fr'), summaryOf(entry, FALLBACK_LANG), '没有 fr 译文时应回落英文');
  /* zh-TW 有译文时用译文；数据里若某版缺 zh-TW，回落也必须是英文而不是 zh-CN */
  assert.notEqual(summaryOf(entry, 'zh-TW'), summaryOf(entry, FALLBACK_LANG));
  assert.deepEqual(
    groupsOf(entry, 'fr').map((g) => g.items.length),
    groupsOf(entry, 'en').map((g) => g.items.length),
    '回落英文时分组结构必须和英文一模一样'
  );
});

test('日期：<time datetime> 用 ISO，显示文本跟着语言走', () => {
  const iso = CHANGELOG[0].date;
  assert.equal(dateText(iso, 'en').includes(String(iso.slice(0, 4))), true);
  assert.match(dateText(iso, 'en'), /[A-Za-z]/u, '英文日期里应该有月份名');
  assert.match(dateText(iso, 'zh-CN'), /年/, '中文日期应该是「2026年11月2日」这种');
  /* 认不出来的语言不该抛 —— 抛了弹窗就打不开 */
  assert.ok(dateText(iso, 'xx-YY'));
  assert.equal(dateText('', 'en'), '');
});

/* 极简 DOM：renderEntry 只用 createElement / appendChild / textContent / setAttribute */
function fakeDoc() {
  const make = (tag) => {
    const node = {
      tagName: tag,
      children: [],
      attributes: {},
      className: '',
      textContent: '',
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      setAttribute(k, v) {
        this.attributes[k] = String(v);
      },
    };
    return node;
  };
  return { createElement: make };
}

/** 把一棵假 DOM 摊平成 [{ tag, text }]，方便断言"画出了什么" */
function walk(node, out = []) {
  out.push({ tag: node.tagName, className: node.className, text: node.textContent, attributes: node.attributes });
  for (const child of node.children) walk(child, out);
  return out;
}

test('渲染：版本 / 日期 / 导语 / 分组 / 条目一个不少，标题层级可调', () => {
  const doc = fakeDoc();
  const entry = CHANGELOG[0];

  const popup = renderEntry(doc, entry, { lang: 'en', versionHeading: null, groupHeading: 'h3' });
  const popupNodes = walk(popup);
  assert.equal(popupNodes.filter((n) => n.tag === 'h3').length >= 1, true, '分组小标题应该是 h3');
  assert.equal(popupNodes.some((n) => n.tag === 'h4'), false, '弹窗里不该出现 h4（层级从 h3 起）');

  const page = renderEntry(doc, entry, { lang: 'en', versionHeading: 'h3', groupHeading: 'h4' });
  const nodes = walk(page);
  assert.equal(nodes.filter((n) => n.tag === 'h3').length, 1, '版本号应该正好一个 h3');
  assert.ok(nodes.some((n) => n.className === 'log-sum' && n.text === summaryOf(entry, 'en')));

  const time = nodes.find((n) => n.tag === 'time');
  assert.ok(time, '缺 <time>');
  assert.equal(time.attributes.datetime, entry.date, '<time datetime> 必须是 ISO 日期');

  const items = nodes.filter((n) => n.tag === 'li');
  assert.equal(items.length, noteCount(entry), '画出来的条目数应与数据一致');
  assert.ok(items.every((li) => li.text.trim()), '有条目是空的');
  /* 阿语 / 希伯来语界面里条目是英文回落，没有 dir="auto" 就会被整段右对齐 */
  assert.ok(items.every((li) => li.attributes.dir === 'auto'), '条目缺 dir="auto"');
  assert.equal(nodes.find((n) => n.className === 'log-sum').attributes.dir, 'auto', '导语缺 dir="auto"');
});

/* ------------------------------------------------------------------ *
 * 扩展 vs 官网：两种口径
 * ------------------------------------------------------------------ */

test('扩展只讲当前这一版，且只讲摘要（不超过 DIGEST_MAX 条）', () => {
  /* 数据里可以有更多条（官网要全列），扩展这边必须截断 ——
     设置页/弹窗是"这一版值不值得升"，不是变更清单。 */
  const doc = fakeDoc();
  const rich = {
    version: '9.9.9',
    date: '2026-01-01',
    summary: { en: 'A release with many small changes in it.' },
    notes: { en: { groups: [
      { label: 'Fixed', items: ['One fix.', 'Two fix.', 'Three fix.'] },
      { label: 'Improved', items: ['One improvement.', 'Two improvement.'] },
    ] } },
  };

  assert.equal(DIGEST_MAX, 3, '扩展里的摘要上限是 3 条');
  const digest = digestOf(rich, 'en');
  assert.equal(digest.groups.reduce((n, g) => n + g.items.length, 0), DIGEST_MAX, '摘要应正好截到上限');
  assert.equal(digest.groups[0].items.length, 3, '按分组顺序取，第一组先拿满');
  assert.equal(digest.groups[1], undefined, '拿满之后不再开新分组');
  assert.equal(digest.summary, 'A release with many small changes in it.', '摘要必须带上导语');

  const nodes = walk(renderEntry(doc, rich, { lang: 'en', limit: DIGEST_MAX }));
  assert.equal(nodes.filter((n) => n.tag === 'li').length, DIGEST_MAX, '弹窗/设置页不该画出全部条目');

  /* 不传 limit 时全画 —— 官网走的是另一条路，但这条给「万一有人复用」兜底 */
  const full = walk(renderEntry(doc, rich, { lang: 'en' }));
  assert.equal(full.filter((n) => n.tag === 'li').length, 5, '不传 limit 应画全部条目');

  /* 一版本来就不超过上限时，不该凭空多画或少画 */
  const small = CHANGELOG[0];
  const smallDigest = digestOf(small, 'en');
  assert.equal(
    smallDigest.groups.reduce((n, g) => n + g.items.length, 0),
    Math.min(noteCount(small), DIGEST_MAX),
    '没超过上限的版本应原样列出'
  );
});

test('设置页只读当前版本：不许把整条时间线铺进去', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'options', 'options.js'), 'utf8');
  const fn = src.slice(src.indexOf('function renderChangelog'), src.indexOf('\n}', src.indexOf('function renderChangelog')));
  assert.ok(fn.includes('changelogEntry('), '设置页应该按当前版本号取记录');
  assert.ok(!/for\s*\(\s*const\s+\w+\s+of\s+CHANGELOG/.test(fn), '设置页不该遍历整份 CHANGELOG');
  assert.ok(fn.includes('DIGEST_MAX'), '设置页也该只画摘要');
});

test('扩展与官网的分工写在了文件头（改之前先读到）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'shared', 'changelog.js'), 'utf8');
  const head = src.slice(0, src.indexOf('export const CHANGELOG'));
  assert.match(head, /only the current release/, '文件头要写清扩展只讲当前版本');
  assert.match(head, /appends to the timeline/, '文件头要写清官网是时间线');
});
