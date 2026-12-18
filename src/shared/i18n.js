/* ============================================================
   UI language (i18n)
   ============================================================

   Why not Chrome's built-in _locales / chrome.i18n:
   It follows the **browser language** and is fixed after installation, while the
   options page must let users pick a language manually (taking effect immediately).
   So the extension carries its own dictionary. The default is English; if no choice
   has been made, it adapts from navigator.language.

   _locales still has to be generated (tools/locales.mjs), but it only covers the
   manifest's name / short_name / description: those are what chrome://extensions
   and the store show, and static files cannot be changed at runtime, so Chrome's
   own mechanism is the only way.

   Dictionary format (see i18n-dict.js): one key per line, 51 translations separated
   by |, in the **same order** as I18N_LANGS. Why not one object per language: a
   missing language is invisible (a missing key is just blank), whereas a single line
   makes a missing or extra segment obvious at a glance. test/i18n.test.mjs checks
   line by line: exactly 51 segments, no empty segment.

   Difference from keyword-masker: there it is a classic script (content.js is
   injected with all_frames), so it can only hang a global var. Here all three pages
   are ESM and the content scripts are a few shims with no UI copy, so this is a
   normal module. But the **dictionary format, language list and lookup/fallback
   semantics** are identical, so translations can be moved between them.
   ============================================================ */

import { I18N_LANGS, I18N_RAW } from './i18n-dict.js';

export const LANGS = I18N_LANGS;

/* 从右往左写的语言：界面要跟着镜像 */
export const RTL_LANGS = ['ar', 'he', 'fa'];

/** 语言选择的存储键（storage.sync：跟着账号走，换设备不用重选）。 */
const LANG_KEY = 'language';

/* 预切分：t() 是热路径（每次刷新界面文案都调），不要每次 split */
const TABLE = (() => {
  const out = {};
  for (const k of Object.keys(I18N_RAW)) out[k] = String(I18N_RAW[k]).split('|');
  return out;
})();

/** 当前语言：{ code, index }。默认英文（第 0 段），也就是词典里的兜底列。 */
let LANG = { code: 'en', index: 0 };

/* ---------------- 语言识别 ---------------- */

/* 把 navigator.language / 存储值 归一到清单里的某一项；认不出来返回 ''。
   几个必须特殊处理的：
     zh-Hans-CN / zh-CN / zh  → zh-CN      zh-Hant-TW / zh-TW / zh-HK / zh-MO → zh-TW
     pt-BR / pt               → pt-BR      pt-PT / pt-AO / pt-MZ → pt-PT（地区变体按母国走）
     es-MX / es-AR / …        → es-419     es-ES / es → es（拉美变体归拉美西语）
     no / no-NO / nb          → nb         （挪威语只有书面语这一列）
     tl / fil                 → fil        （他加禄语的旧代码是 tl）
     in / id                  → id         （印尼语的旧代码是 in） */
export function normalizeLang(tag) {
  if (!tag) return '';
  let t = String(tag).toLowerCase().replace(/_/g, '-');
  if (t === 'in') t = 'id';
  if (t === 'iw') t = 'he';
  if (t === 'tl') t = 'fil';
  if (t === 'no' || t.indexOf('no-') === 0) t = 'nb';
  const base = t.split('-')[0];

  if (base === 'zh') {
    /* 有明确的大写/地区线索才给繁体，其余一律简体 */
    return /(^|-)hant|-tw|-hk|-mo/.test(t) ? 'zh-TW' : 'zh-CN';
  }
  if (base === 'pt') return /-br/.test(t) || t === 'pt' ? 'pt-BR' : 'pt-PT';
  /* 光秃秃的 es 按**欧洲西语**走：浏览器报 es 的多是西班牙用户；
     只有明确的拉美地区（es-MX / es-AR …）才归 es-419。 */
  if (base === 'es') return t === 'es' || /-es$/.test(t) ? 'es' : 'es-419';

  for (const [code] of LANGS) if (code.toLowerCase() === t) return code;
  for (const [code] of LANGS) if (code.toLowerCase() === base) return code;
  return '';
}

/**
 * 没选过语言时的自动适配：
 *   chrome.i18n.getUILanguage()（浏览器界面语言）→ navigator.languages → navigator.language → 英文。
 *
 * 为什么把 `chrome.i18n` 放第一位：扩展里它才是"界面语言"。`navigator.language`
 * 是 Accept-Language 的首选，机器上装过第二语言时两者会不一样 —— 用户看到的
 * 浏览器菜单是日语，但网页语言偏好第一位是英语，那时候按 navigator 猜就会猜错。
 * 而且这个值只有**首帧**用得上：用户一旦在设置里选过，`loadLang()` 直接读存储。
 */
export function detectLang() {
  const tags = [];
  try {
    if (typeof chrome !== 'undefined' && chrome.i18n && chrome.i18n.getUILanguage) {
      tags.push(chrome.i18n.getUILanguage());
    }
  } catch {
    /* 拿不到就算了，还有 navigator */
  }
  try {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    if (nav) {
      if (nav.languages && nav.languages.length) tags.push(...nav.languages);
      if (nav.language) tags.push(nav.language);
    }
  } catch {
    /* 认不出来就当英文 */
  }
  for (const tag of tags) {
    const hit = normalizeLang(tag);
    if (hit) return hit;
  }
  return 'en';
}

function indexOf(code) {
  const i = LANGS.findIndex(([c]) => c === code);
  return i < 0 ? 0 : i;
}

export function currentLang() {
  return LANG.code;
}

export function isRtl(code) {
  return RTL_LANGS.indexOf(code || LANG.code) !== -1;
}

/* ---------------- 取词 ---------------- */

/** t('toast.renamed', { name: 'x' }) —— 缺 key 时返回 key 本身（比空白好排查），
 *  缺某语言的译文时退回英文（第 0 段）。 */
export function t(key, params) {
  const row = TABLE[key];
  if (!row) return key;
  let s = row[LANG.index];
  if (s === undefined || s === '') s = row[0];
  if (s === undefined) return key;
  if (params) {
    s = s.replace(/\{(\w+)\}/g, (m, name) =>
      params[name] === undefined || params[name] === null ? m : String(params[name])
    );
  }
  return s;
}

/** 这个 key 在词典里吗？（给「key 是拼出来的」那几处兜底用） */
export function has(key) {
  return !!TABLE[key];
}

/**
 * 把某个 key 翻成**指定语言**，而不是当前语言。
 *
 * 只有自动生成的名字用得上：`defaultSnapshotName(names, 'ja')` 要的是日语前缀，
 * 而这个名字一旦落盘就与界面语言无关了（用户后来换成法语，旧名字不该跟着变）。
 * 别拿它当 `t()` 用 —— 界面上的文案永远跟当前语言走。
 */
export function tIn(lang, key) {
  const row = TABLE[key];
  if (!row) return key;
  const s = row[indexOf(normalizeLang(lang) || 'en')];
  return s === undefined || s === '' ? row[0] : s;
}

/**
 * 某个 key 在**所有**语言下的译文（顺序同 `I18N_LANGS`）。
 *
 * 只有一件事用得上：判断"这个名字还是系统自动起的，还是用户自己改过"。
 * 默认容器名在 51 门语言里各不相同，而库里存的那一份可能是**任何**一门 ——
 * 用户装的时候是中文，后来在设置里换成了英文，名字仍然是「容器0」。
 * 想认出它，就得把每一门的写法都拿在手上。
 *
 * 别拿它当界面文案用：界面上永远只显示当前语言那一条（`t()`）。
 */
export function tAll(key) {
  const row = TABLE[key];
  return row ? row.slice() : [];
}

/**
 * 带数量的文案：`tCount('sess.tabCount', 1)` → "1 tab"，`…, 3` → "3 tabs"。
 *
 * 词典里成对出现：复数那条叫 `xxxCount`，单数那条是它加 `One`。
 * 只有 `n === 1` 走单数，`0` 走复数（"0 tabs" —— 英语就是这样）。
 *
 * 为什么只分两档、不做 CLDR 那套规则（俄语按 2/5 分档、阿拉伯语六档）：
 * 这套词典是手写的「一行 51 段」，运行时没有复数类别信息可用；
 * 而这些计数在实际界面里几乎只有 1 和「很多」，两档已经消掉了最刺眼的那类错
 * （`1 tabs`）。真要分档，就得把每条文案拆成按语言的函数，代价远大于收益。
 *
 * 配了单数版的只有**常驻**显示的数量（容器卡片、侧栏里那句标签页数）——
 * 它会一直挂在那儿，`1 tabs` 天天被看见。一次性提示（toast）里没配：
 * 一闪而过，且那些句子更长，逐门语言手写单数形的出错面比收益大。
 */
export function tCount(key, n, params) {
  const k = TABLE[`${key}One`] && Number(n) === 1 ? `${key}One` : key;
  return t(k, { ...(params || {}), n });
}

/* ---------------- 落 DOM ----------------
   静态文案不写死在标签里，而是标一个 key：

     <span data-i18n="common.ok"></span>
     <button data-i18n-title="common.close"></button>
     <input data-i18n-placeholder="snap.filter" />
     <p data-i18n-html="opt.proxyBody"></p>        ← 译文里带 <b> 时用这个

   带占位符的译文再补一个 data-i18n-args（值是 JSON 对象）：

     <span data-i18n="snap.count" data-i18n-args='{"n":3}'></span>

   ⚠ args 用**单引号**属性包 JSON（里面是双引号）。
   ⚠ 标签里**不留原文**：留着就是第二份真源 —— 改了词典忘了 HTML，
   界面永远显示旧那句。首帧由 html.i18n-boot 盖着（见 ui.css），
   揭开之前 applyI18n 已经铺完。 */
const ATTRS = [
  ['data-i18n', 'text'],
  ['data-i18n-html', 'html'],
  ['data-i18n-title', 'title'],
  ['data-i18n-aria', 'aria'],
  ['data-i18n-placeholder', 'placeholder'],
  ['data-i18n-alt', 'alt'],
];

function parseArgs(raw) {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** 把 root 子树里所有带 data-i18n* 的节点铺上当前语言的文案。
 *  返回是否找到了任何节点（给「这一屏有没有静态文案」的判断用）。 */
export function applyI18n(root) {
  const scope = root || (typeof document !== 'undefined' ? document : null);
  if (!scope || !scope.querySelectorAll) return false;
  for (const [attr, kind] of ATTRS) {
    for (const node of scope.querySelectorAll(`[${attr}]`)) {
      const text = t(node.getAttribute(attr), parseArgs(node.getAttribute('data-i18n-args')));
      if (kind === 'text') node.textContent = text;
      else if (kind === 'html') node.innerHTML = text;
      else if (kind === 'title') node.title = text;
      else if (kind === 'aria') node.setAttribute('aria-label', text);
      else if (kind === 'alt') node.alt = text;
      else node.placeholder = text;
    }
  }
  /* <html lang> 与书写方向：屏幕阅读器、以及 ar 的镜像排版都靠它 */
  try {
    const doc = scope.ownerDocument || (scope.nodeType === 9 ? scope : null);
    const html = doc ? doc.documentElement : null;
    if (html) {
      html.setAttribute('lang', LANG.code);
      html.setAttribute('dir', isRtl() ? 'rtl' : 'ltr');
    }
  } catch {
    /* ignore */
  }
  return true;
}

/** 揭开首帧遮罩。无论 i18n 成功与否都必须调用 —— 否则词典坏了整个界面就是白的。
 *  页面在 main() 里 applyI18n 之后调它；再加一个 watchdog 兜底（见 bootI18n）。 */
export function revealFirstFrame() {
  try {
    document.documentElement.classList.remove('i18n-boot');
  } catch {
    /* ignore */
  }
}

/* ---------------- 切换语言 ---------------- */

/** 只改内存状态，不落盘、不刷界面。返回是否真的变了。 */
function setLangLocal(code) {
  const hit = normalizeLang(code) || 'en';
  const changed = hit !== LANG.code;
  LANG = { code: hit, index: indexOf(hit) };
  return changed;
}

const SUBS = [];
let watchBound = false;

export function onLangChange(fn) {
  if (typeof fn === 'function' && SUBS.indexOf(fn) === -1) SUBS.push(fn);
}

function emitLangChange() {
  for (const fn of SUBS) {
    try {
      fn(LANG.code);
    } catch {
      /* 一个订阅者出错别影响其他 */
    }
  }
}

function initWatch() {
  if (watchBound) return;
  watchBound = true;
  try {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.onChanged) return;
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync' || !changes[LANG_KEY]) return;
      if (setLangLocal(changes[LANG_KEY].newValue)) emitLangChange();
    });
  } catch {
    /* 没有 storage 就算了，只影响「实时跟随」，不影响首帧 */
  }
}

/** 读一次存储里的选择；没存过就自动适配。
 *  用 Promise 包着 —— 三个页面都要在「第一帧」之前拿到它。 */
export function loadLang() {
  initWatch();
  return new Promise((resolve) => {
    const done = (stored) => {
      setLangLocal(stored || detectLang());
      resolve(LANG.code);
    };
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.sync) {
        return done('');
      }
      chrome.storage.sync.get({ [LANG_KEY]: '' }, (res) => {
        /* 读存储失败（扩展上下文失效等）也要 resolve，否则首帧永远揭不开 */
        void (chrome.runtime && chrome.runtime.lastError);
        done(res && res[LANG_KEY]);
      });
    } catch {
      done('');
    }
  });
}

/** 已经拿到存储值的时候用它（页面把语言和别的配置一起读了，省一次 round-trip）。 */
export function useLang(code) {
  initWatch();
  setLangLocal(code || detectLang());
  return LANG.code;
}

/** 切换语言 + 落盘，然后广播给订阅者（本窗口也要刷一遍界面）。 */
export function setLang(code) {
  setLangLocal(code);
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
      chrome.storage.sync.set({ [LANG_KEY]: LANG.code });
    }
  } catch {
    /* 存不上也先把界面切了 */
  }
  emitLangChange();
  return LANG.code;
}

/**
 * 后台专用的入口：读一次语言，之后跟着 `storage.onChanged` 走。
 *
 * 和 `bootI18n()` 的差别只有一条 —— **不碰 DOM**（service worker 里没有 document）。
 * 幂等：只有第一次真去读存储，之后复用同一个 promise；后台的每条消息、
 * 每次重建右键菜单都会调它，不能每次都 round-trip 一次 `storage.sync`。
 *
 * 为什么不在模块顶层 await：MV3 的 service worker 顶层 await 会把监听器的注册
 * 推到 promise 落地之后，第一次唤醒时 `onInstalled` 可能就此丢掉。所以让
 * 「读语言」和「注册监听器」并行，谁先到都行 —— 消息处理前 await 一下即可。
 */
let langBoot = null;
export function ensureLang() {
  if (!langBoot) langBoot = loadLang();
  return langBoot;
}

/**
 * 页面启动的统一入口：读语言 → 铺静态文案 → 揭开首帧。
 *
 * 返回当前语言代码。页面拿到之后照常渲染动态内容；
 * 语言变了再调一次 applyI18n + 自己的 render 即可（见 onLangChange 的用法）。
 */
export async function bootI18n() {
  const code = await loadLang();
  applyI18n(document);
  revealFirstFrame();
  return code;
}
