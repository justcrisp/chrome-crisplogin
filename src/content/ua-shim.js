/**
 * MAIN-world UA override: makes the page's JS and its request headers claim the
 * same identity.
 *
 * DNR can only change network headers, not `navigator.userAgent`. For a synchronous
 * check in <head> such as `if (/iPhone/.test(navigator.userAgent)) location.replace('/m')`
 * to see the fake identity, the override must be in place at document_start and must
 * already know the UA at that moment.
 *
 * So there are two paths, and both are required:
 *   1. Synchronous path. When the extension opens a tab, it puts the UA into the URL
 *      fragment (`#__crisplogin__…;ua=…`). storage-shim parses it at document_start
 *      and hands it to us via `__crisploginUaHint`. This works on the first
 *      navigation, which is exactly when the UA matters most.
 *   2. Asynchronous path. Tabs the user opens (Cmd+T, typing in the address bar)
 *      have no fragment, so the ISOLATED bridge has to ask the background for config
 *      (usually a few milliseconds). Late is better than never, and after a reload,
 *      as long as the window is still the same container, the next navigation takes
 *      the first path.
 *
 * This overrides more than `userAgent`. Changing only that while leaving the real
 * `platform` / `userAgentData` makes the fingerprint contradict itself, which is
 * easier to detect than changing nothing. So the whole set changes together, and
 * the value rules match `uaProfile()` in `src/shared/ua.js` (both take only the UA
 * string, and test/ua.test.mjs pins them so they cannot drift apart).
 */
(() => {
  if (window.__crisploginUaInstalled) return;
  window.__crisploginUaInstalled = true;

  const nav = window.navigator;
  const proto = nav && Object.getPrototypeOf(nav);
  if (!proto) return;

  const desc = (key) => {
    try {
      return Object.getOwnPropertyDescriptor(proto, key) || null;
    } catch {
      return null;
    }
  };

  const native = {
    userAgent: desc('userAgent'),
    appVersion: desc('appVersion'),
    platform: desc('platform'),
    vendor: desc('vendor'),
    maxTouchPoints: desc('maxTouchPoints'),
    userAgentData: desc('userAgentData'),
  };

  /** "用浏览器真实值"的哨兵：和"真的返回 undefined"要分得开 */
  const NATIVE = Symbol('native');

  /** 当前身份；null = 还没拿到配置，一切照旧 */
  let id = null;

  const GREASE_BRAND = 'Not?A_Brand';
  const GREASE_VERSION = '24';

  /**
   * UA 串 → 身份。和 `shared/ua.js` 的 `uaProfile()` 是同一套规则 ——
   * content script 不能用 ESM import，只能各写一份；`test/ua.test.mjs`
   * 拿全部预设逐字段比对，两边一旦漂了就红。
   */
  function derive(ua) {
    if (!ua) return null;
    const ios = /iPhone|iPad|iPod/.test(ua);
    const android = /Android/.test(ua);
    const mobile = ios || android || /Mobile\//.test(ua);

    let platform = '';
    let navPlatform = '';
    let platformVersion = '';
    if (ios) {
      platform = 'iOS';
      navPlatform = /iPad/.test(ua) ? 'iPad' : 'iPhone';
      const m = /OS (\d+)_(\d+)/.exec(ua);
      platformVersion = m ? `${m[1]}.${m[2]}` : '';
    } else if (android) {
      platform = 'Android';
      navPlatform = 'Linux armv81';
      const m = /Android (\d+)/.exec(ua);
      platformVersion = m ? `${m[1]}.0.0` : '';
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

    return {
      ua,
      appVersion: ua.replace(/^Mozilla\//, ''),
      platform,
      navPlatform,
      platformVersion,
      mobile,
      chromium,
      brands: chromium
        ? [
            { brand: 'Chromium', version: major },
            { brand: edge ? 'Microsoft Edge' : 'Google Chrome', version: major },
            { brand: GREASE_BRAND, version: GREASE_VERSION },
          ]
        : [],
      fullVersion: full,
      vendor: chromium ? 'Google' : 'Apple Computer, Inc.',
      maxTouchPoints: mobile ? 5 : 0,
      architecture: android || ios ? '' : 'x86',
      bitness: android || ios ? '' : '64',
      model: android ? (/Android \d+; ([^)]+?)\)/.exec(ua) || [])[1] || '' : '',
    };
  }

  /**
   * `navigator.userAgentData`（Client Hints 的 JS 侧）。
   * 非 Chromium 身份返回 undefined —— 真 Safari 根本没有这个 API，
   * 留着它等于自己说"我其实是 Chrome"。
   */
  function uaData(p) {
    if (!p || !p.chromium) return undefined;
    const data = {
      brands: p.brands.map((b) => ({ brand: b.brand, version: b.version })),
      mobile: p.mobile,
      platform: p.platform,
      getHighEntropyValues(hints) {
        const all = {
          architecture: p.architecture,
          bitness: p.bitness,
          brands: data.brands,
          fullVersionList: p.brands.map((b) => ({ brand: b.brand, version: p.fullVersion })),
          mobile: p.mobile,
          model: p.model,
          platform: p.platform,
          platformVersion: p.platformVersion,
          uaFullVersion: p.fullVersion,
          wow64: false,
        };
        const out = { brands: data.brands, mobile: p.mobile, platform: p.platform };
        for (const hint of Array.isArray(hints) ? hints : []) {
          if (hint in all) out[hint] = all[hint];
        }
        return Promise.resolve(out);
      },
      toJSON() {
        return { brands: data.brands, mobile: p.mobile, platform: p.platform };
      },
    };
    try {
      Object.defineProperty(data, Symbol.toStringTag, { value: 'NavigatorUAData' });
    } catch {
      /* ignore */
    }
    return data;
  }

  /**
   * 装一层 getter，读的时候才算。
   *
   * 一次性定义、永远不重定义：配置晚到时只换 `id`，页面已经拿到的引用
   * （比如 `const n = navigator`）下次读也能读到新值。
   */
  function override(key, compute) {
    const d = native[key];
    if (!d || typeof d.get !== 'function') return;
    try {
      Object.defineProperty(proto, key, {
        configurable: true,
        enumerable: d.enumerable,
        get() {
          const v = compute();
          return v === NATIVE ? d.get.call(this) : v;
        },
      });
    } catch {
      /* 极少数页面会冻结 Navigator.prototype：放弃这一项，别的照改 */
    }
  }

  const pick = (fn) => () => (id ? fn(id) : NATIVE);

  override('userAgent', pick((p) => p.ua));
  override('appVersion', pick((p) => p.appVersion));
  override('platform', pick((p) => p.navPlatform));
  override('vendor', pick((p) => p.vendor));
  override('maxTouchPoints', pick((p) => p.maxTouchPoints));
  override('userAgentData', pick((p) => uaData(p)));

  function apply(ua) {
    const next = derive(String(ua || ''));
    if (!next) return;
    id = next;
  }

  /*
   * 和 storage-shim 的握手，两个方向都要接：
   *   - 它先跑：把解析出来的 UA 放在 `__crisploginUaHint`，我们这里读；
   *   - 我们先跑：它解析完调用 `__crisploginApplyUa`。
   * 谁先谁后取决于 manifest 里的声明顺序，不能赌。
   */
  window.__crisploginApplyUa = apply;
  if (typeof window.__crisploginUaHint === 'string' && window.__crisploginUaHint) {
    apply(window.__crisploginUaHint);
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.__crisplogin !== 'ua') return;
    apply(data.ua);
  });
})();
