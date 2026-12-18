/**
 * src/shared/links.js: the three footer links on the options page (website /
 * feedback / privacy policy).
 *
 * Why addresses are injected at build time instead of hard-coded in HTML:
 *   staging and production are two separate sites (different domains), and the
 *   privacy policy path also sits under the Worker's BASE_PATH. Hard-coding one sends
 *   test-build links to the production site, or the reverse. Either way the link
 *   opens something, just the wrong thing.
 *
 * Why an empty address hides the whole row instead of drawing a dead button:
 *   An unset address means this build is not ready for the public yet. The check
 *   lives in `footerLinks()`; callers just render the returned array. An empty array
 *   means the footer row does not exist.
 *
 * The check matches `storeUrl()` in src/shared/review.js: **only http(s):// and
 * mailto:** are accepted. In source mode the placeholder string is still there
 * (`__CG_SITE_URL__`); it does not match either prefix, so it is filtered out
 * naturally. There is no need to match "the shape of a placeholder" in the regex,
 * which would itself be flagged as an un-injected placeholder by the build's
 * leftover-placeholder check and make every build fail.
 */

/** Injected at build time (see buildPlaceholders in tools/lib/config.mjs). */
export const LINKS_CFG = Object.freeze({
  site: '__CG_SITE_URL__',
  feedback: '__CG_FEEDBACK_URL__',
  privacy: '__CG_PRIVACY_URL__',
});

/** 能直接塞进 `<a href>` 的形态。mailto 也算 —— 反馈入口现在就是 support 邮箱。 */
const USABLE = /^(https?:\/\/|mailto:)/i;

function usable(url) {
  const text = String(url || '').trim();
  return USABLE.test(text) ? text : '';
}

/**
 * 页脚入口清单（顺序即展示顺序）。
 *   · `key` 是词典里的文案 key（51 门语言都有一份）
 *   · 隐私政策排最后：它是"要查的时候才找"的那一类，不该抢在反馈前面
 */
const SLOTS = Object.freeze([
  { id: 'site', key: 'ft.site' },
  { id: 'feedback', key: 'ft.feedback' },
  { id: 'privacy', key: 'ft.privacy' },
]);

/**
 * 当前构建里真的可用的入口。空数组 = 页脚不出现那一行。
 * @returns {{ id: string, key: string, url: string }[]}
 */
export function footerLinks() {
  const out = [];
  for (const slot of SLOTS) {
    const url = usable(LINKS_CFG[slot.id]);
    if (url) out.push({ id: slot.id, key: slot.key, url });
  }
  return out;
}

/** mailto 不该开新标签页（会留下一个空白页）；http(s) 该开。 */
export function opensNewTab(url) {
  return !/^mailto:/i.test(String(url || ''));
}

/* ------------------------------------------------------------------ *
 * 官网的更新日志页
 *
 * 扩展里只放**当前这一版**的摘要，完整时间线在官网 —— 所以需要一个能点过去的地址。
 * ------------------------------------------------------------------ */

/**
 * 官网真的有更新日志页的语言。
 *
 * 与 `source/web/i18n/languages.json` 里 `shipped: true` 的那批一一对应；
 * 对不上的后果是「点了 404」，所以 `source/test/changelog-web.test.mjs` 拿那份
 * registry 逐字比对，改一边不改另一边会立刻红。
 */
export const SITE_LANGS = Object.freeze([
  'en', 'ar', 'de', 'es', 'id', 'it', 'ja', 'ko', 'pl', 'pt-BR', 'ru', 'tr', 'zh-CN', 'zh-TW',
]);

/**
 * 某个界面语言该去官网哪一版更新日志。
 *
 * `site_url` 本身带语言段（`…/login-expert/en/`），所以不能直接拼 —— 先把它
 * 拆成「前缀 + 站点自己的语言」，再换成本界面的语言。官网没有这门语言就回落到
 * 站点自己的那一版：宁可给人看英文，也不要给一个 404。
 *
 * 拆出来一个纯函数是为了能测：打包前 `LINKS_CFG.site` 还是占位串，
 * 只测 `changelogUrl()` 的话真正的拼接逻辑一行都跑不到。
 */
export function changelogUrlFor(site, lang) {
  const base0 = usable(site);
  if (!base0) return '';

  const m = /^(.*\/)([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)?)\/?$/.exec(base0);
  const base = m ? m[1] : `${base0.replace(/\/+$/, '')}/`;
  const own = m ? m[2] : 'en';
  const want = SITE_LANGS.includes(String(lang || '')) ? String(lang) : own;
  return `${base}${want}/changelog.html`;
}

/** 当前构建里的官网更新日志地址；没配站点地址就是空串（调用方据此隐藏入口）。 */
export function changelogUrl(lang) {
  return changelogUrlFor(LINKS_CFG.site, lang);
}
