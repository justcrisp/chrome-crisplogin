/**
 * 评价引导 —— 商店地址 + 「这是哪个浏览器」。
 *
 * 为什么地址要打包期注入而不是写死：Chrome 应用店和 Edge 加载项商店是**两个**
 * 不同的 listing，ID 不同、域名不同。写死一份的后果是 Edge 用户点「去评价」
 * 被送到 Chrome 应用店，那里要么 404，要么让他装一个已经装过的扩展。
 *
 * 为什么留空时**不弹**提示（而不是弹一个点了没反应的按钮）：
 * 地址还没填就说明这一版还没上架，这时候拉评价只会换来"点了没反应"。
 * 判据放在 `storeUrl()` 里，调用方只管"拿到空串就别显示"。
 */

/** 打包期注入（见 tools/build.mjs 的 INJECT_TOKENS）。源码状态下是占位串。 */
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
