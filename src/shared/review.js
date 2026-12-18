/**
 * Review prompt: store URL plus "which browser is this".
 *
 * Why the address is injected at build time instead of hard-coded: the Chrome Web
 * Store and Edge Add-ons are **two** different listings with different IDs and
 * domains. Hard-coding one sends Edge users who click "Rate" to the Chrome Web Store,
 * where they get a 404 or are asked to install an extension they already have.
 *
 * Why an empty address **does not show the prompt** (instead of showing a dead
 * button): an unfilled address means this build is not listed yet, and asking for a
 * review then only produces "I clicked and nothing happened". The check lives in
 * `storeUrl()`; callers just do not show anything when they get an empty string.
 */

/** Injected at build time (see INJECT_TOKENS in tools/build.mjs). Placeholder strings in source mode. */
export const REVIEW_CFG = Object.freeze({
  chromeUrl: '__CG_REVIEW_CHROME_URL__',
  edgeUrl: '__CG_REVIEW_EDGE_URL__',
});

/**
 * 是不是 Edge。
 *
 * 两个判据一起看，因为单独任何一个都会漏：
 *   · UA 里的 `Edg/` 是 Edge 自己的标记（`Edge/` 是老版本，两个都认）；
 *   · `update_url` 是商店装的扩展才有的字段，Edge 装的那份指向 microsoft.com。
 * 从源码加载（开发者模式）时 `update_url` 不存在，那时只能靠 UA ——
 * 而那种情况下地址本来就可能是空的，两个判据都不成立也无所谓。
 */
export function isEdge() {
  try {
    const ua = String((globalThis.navigator && navigator.userAgent) || '');
    if (/\bEdg[A-Z]?\//.test(ua) || /\bEdge\//.test(ua)) return true;
  } catch {
    /* ignore */
  }
  try {
    const m = chrome.runtime.getManifest();
    if (m && /microsoft\.com/i.test(String(m.update_url || ''))) return true;
  } catch {
    /* ignore */
  }
  return false;
}

/** 当前浏览器对应的评价地址；没配就是空串（调用方据此不显示提示）。 */
export function storeUrl() {
  const url = isEdge() ? REVIEW_CFG.edgeUrl : REVIEW_CFG.chromeUrl;
  const text = String(url || '').trim();
  // 占位串还在（没打包）时也算"没配" —— 否则调试时点一下会跳到一个 __CG_ 开头的地址
  if (!/^https?:\/\//i.test(text)) return '';
  return text;
}
