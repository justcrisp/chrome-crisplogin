/**
 * Browser UA presets (shared by popup / side panel / background / page shims).
 *
 * One identity has to change in three places; missing one makes it contradict itself,
 * and a contradiction is easier to detect than no change at all:
 *   1. the `user-agent` request header (DNR modifyHeaders, see isolation.js);
 *   2. the `sec-ch-ua*` request headers (Client Hints, also DNR; values are computed
 *      here);
 *   3. `navigator.*` in the page (the MAIN-world ua-shim; values are computed here
 *      too).
 *
 * So a preset is just one UA string; everything else is **derived** from it
 * (`uaProfile`): platform, mobile or not, Chromium major version. Deriving instead
 * of hand-filling matters because a hand-filled copy eventually disagrees with the UA
 * string, and the user ends up with a fingerprint that is half Windows and half
 * macOS.
 *
 * What is stored is the preset id (`session.ua`), not the full UA string: strings are
 * long and drift, and the dropdown selects this id, so there is no need to look it up
 * again after storing.
 */

/**
 * The text presets show in the dropdown.
 *
 * `t` is passed in by the caller instead of importing the dictionary here. The
 * background's DNR rule builder also uses this module, and the background should not
 * read `chrome.storage` for a dropdown. Brand plus OS name (Chrome · macOS) is not
 * translated; only the two entries with a labelKey follow the UI language.
 */
export const uaLabel = (preset, t) => (preset.labelKey ? t(preset.labelKey) : preset.label);

export const UA_PRESETS = [
  // label 是「品牌 + 系统名」，不翻译；labelKey 指给词典，给需要翻的那两条。
  { id: '', label: 'Don\'t change (browser default)', labelKey: 'ua.default', ua: '' },
  {
    id: 'chrome-mac',
    label: 'Chrome · macOS',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  },
  {
    id: 'chrome-win',
    label: 'Chrome · Windows',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  },
  {
    id: 'edge-win',
    label: 'Edge · Windows',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0',
  },
  {
    id: 'safari-mac',
    label: 'Safari · macOS',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15',
  },
  {
    id: 'iphone',
    label: 'Safari · iPhone',
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1',
  },
  {
    id: 'android',
    label: 'Chrome · Android',
    ua: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
  },
  {
    id: 'wechat',
    label: 'WeChat built-in browser',
    labelKey: 'ua.wechat',
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.56(0x1800382b) NetType/WIFI Language/zh_CN',
  },
];

const BY_ID = new Map(UA_PRESETS.map((p) => [p.id, p]));

/** 预设 id → UA 字符串；未知 id / 空 id 都返回 ''（= 不覆盖）。 */
export function uaStringFor(id) {
  const hit = BY_ID.get(String(id || ''));
  return hit ? hit.ua : '';
}

/** 预设 id 一定落在已知列表里，否则退回"不修改"。 */
export function normalizeUaId(id) {
  const key = String(id || '');
  return BY_ID.has(key) ? key : '';
}

/**
 * GREASE 品牌。真实 Chrome 每次启动会随机挑一个（`Not?A_Brand` / `Not A;Brand`
 * / `Not)A;Brand` …）并随机排序，为的是防止站点只认某个固定顺序。
 * 我们固定成一个 —— 随机化能挡住的那类检测，靠一个扩展也挡不住；
 * 但**不能没有**：少了 GREASE 项本身就是"这不是真 Chrome"的标记。
 */
const GREASE_BRAND = 'Not?A_Brand';
const GREASE_VERSION = '24';

/**
 * UA 串 → 一套自洽的身份描述。空 id 返回 null（= 什么都不改）。
 *
 * `chromium` 决定要不要发 Client Hints：Safari / 微信内置浏览器都不发，
 * 这时候还留着 `sec-ch-ua` 请求头，等于自己承认"UA 是假的"。
 */
export function uaProfile(id) {
  const ua = uaStringFor(id);
  if (!ua) return null;

  const ios = /iPhone|iPad|iPod/.test(ua);
  const android = /Android/.test(ua);
  const mobile = ios || android || /Mobile\//.test(ua);

  let platform = '';
  let navPlatform = '';
  let platformVersion = '';
  if (ios) {
    platform = 'iOS';
    // iPhone 上 Safari 报的是 "iPhone"，微信 webview 也一样
    navPlatform = /iPad/.test(ua) ? 'iPad' : 'iPhone';
    platformVersion = (/OS (\d+)_(\d+)/.exec(ua) || []).slice(1, 3).join('.') || '';
  } else if (android) {
    platform = 'Android';
    navPlatform = 'Linux armv81';
    platformVersion = (/Android (\d+)/.exec(ua) || [])[1] ? `${(/Android (\d+)/.exec(ua) || [])[1]}.0.0` : '';
  } else if (/Windows/.test(ua)) {
    platform = 'Windows';
    navPlatform = 'Win32';
    platformVersion = '15.0.0';
  } else if (/Macintosh/.test(ua)) {
    platform = 'macOS';
    navPlatform = 'MacIntel';
    platformVersion = '14.6.1';
  } else if (/Linux/.test(ua)) {
    platform = 'Linux';
    navPlatform = 'Linux x86_64';
    platformVersion = '6.6.0';
  }

  const edge = /Edg\/([\d.]+)/.exec(ua);
  const chrome = /Chrome\/([\d.]+)/.exec(ua);
  const chromium = !!(edge || chrome);
  const full = (edge || chrome || [])[1] || '';
  const major = full.split('.')[0] || '';

  const brands = chromium
    ? [
        { brand: 'Chromium', version: major },
        { brand: edge ? 'Microsoft Edge' : 'Google Chrome', version: major },
        { brand: GREASE_BRAND, version: GREASE_VERSION },
      ]
    : [];

  return {
    ua,
    /** 页面里 `navigator.appVersion`：UA 去掉 "Mozilla/" 前缀，和真浏览器一致 */
    appVersion: ua.replace(/^Mozilla\//, ''),
    platform,
    navPlatform,
    platformVersion,
    mobile,
    chromium,
    brands,
    fullVersion: full,
    major,
    vendor: chromium ? 'Google' : 'Apple Computer, Inc.',
    maxTouchPoints: mobile ? 5 : 0,
    architecture: android || ios ? '' : 'x86',
    bitness: android || ios ? '' : '64',
    model: android ? ((/Android \d+; ([^)]+?)\)/.exec(ua) || [])[1] || '') : '',
  };
}

/**
 * Client Hints 三个低熵请求头。
 *
 * 返回 `{ set: {...} }` 或 `{ remove: [...] }`：
 * 非 Chromium 身份要**删掉**这三个头，而不是改成空值 —— 真 Safari 根本不发。
 */
export function secChHeaders(id) {
  const p = uaProfile(id);
  if (!p) return null;
  if (!p.chromium) {
    return { remove: ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'] };
  }
  return {
    set: {
      'sec-ch-ua': p.brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', '),
      'sec-ch-ua-mobile': p.mobile ? '?1' : '?0',
      'sec-ch-ua-platform': `"${p.platform}"`,
    },
  };
}
