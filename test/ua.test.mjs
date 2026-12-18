/**
 * 浏览器 UA：一套身份要同时改请求头、Client Hints 和页面里的 JS。
 *
 * 这里测两件事：
 *   1. `shared/ua.js` 从 UA 串推出的身份对不对（`uaProfile` / `secChHeaders`）；
 *   2. `content/ua-shim.js` 在页面里真的把那几个 `navigator.*` 换掉了 ——
 *      而且和上面推出来的**逐字段一致**。
 *
 * 第 2 条里那个"一致"是关键：content script 不能用 ESM import，推导逻辑
 * 只能各写一份。这份测试就是防止两份代码悄悄漂开的销子。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

import { UA_PRESETS, secChHeaders, uaProfile, uaStringFor } from '../src/shared/ua.js';

const SHIM = fs.readFileSync(new URL('../src/content/ua-shim.js', import.meta.url), 'utf8');

/** 假的"浏览器真实身份"：Mac 上的 Chrome 141 */
const REAL_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

/**
 * 在 vm 里跑一遍 ua-shim，拿回那个假页面的 window。
 *
 * 必须在**同一个 realm** 里造 navigator：跨 realm 的 `Object.getPrototypeOf`
 * 和 defineProperty 虽然也能用，但 `Symbol.toStringTag`、原型链判断这些
 * 细节会变得不可靠，测出来的东西就不代表真实页面了。
 */
function loadPage({ hint = '' } = {}) {
  const context = vm.createContext({});
  vm.runInContext(
    `
    globalThis.window = globalThis;
    const listeners = {};
    globalThis.addEventListener = (type, fn) => {
      (listeners[type] = listeners[type] || []).push(fn);
    };
    globalThis.__deliver = (data) => {
      for (const fn of listeners.message || []) fn({ source: window, data });
    };

    class FakeNavigator {}
    const define = (key, value) =>
      Object.defineProperty(FakeNavigator.prototype, key, {
        configurable: true,
        enumerable: true,
        get() { return value; },
      });
    define('userAgent', ${JSON.stringify(REAL_UA)});
    define('appVersion', ${JSON.stringify(REAL_UA.replace(/^Mozilla\//, ''))});
    define('platform', 'MacIntel');
    define('vendor', 'Google');
    define('maxTouchPoints', 0);
    define('userAgentData', { platform: 'macOS', mobile: false, brands: [] });
    globalThis.navigator = new FakeNavigator();

    // storage-shim 先跑的话，UA 提示已经躺在这里了
    globalThis.__crisploginUaHint = ${JSON.stringify(hint)};
  `,
    context
  );
  vm.runInContext(SHIM, context);
  return context;
}

test('uaProfile：平台、移动端、Chromium 全从 UA 串里推出来', () => {
  assert.equal(uaProfile('chrome-win').platform, 'Windows');
  assert.equal(uaProfile('chrome-win').mobile, false);
  assert.equal(uaProfile('chrome-win').navPlatform, 'Win32');

  assert.equal(uaProfile('android').platform, 'Android');
  assert.equal(uaProfile('android').mobile, true);
  assert.equal(uaProfile('android').model, 'Pixel 9');

  assert.equal(uaProfile('iphone').platform, 'iOS');
  assert.equal(uaProfile('iphone').chromium, false, 'Safari 不是 Chromium，不发 Client Hints');
  assert.equal(uaProfile('wechat').chromium, false, '微信 webview 也不发');
  assert.equal(uaProfile('safari-mac').vendor, 'Apple Computer, Inc.');

  assert.equal(uaProfile(''), null, '不修改就没有身份可推');
  assert.equal(uaProfile('nope'), null);
});

test('Client Hints：Chromium 身份发三个头，Safari 身份要删掉三个头', () => {
  const win = secChHeaders('chrome-win');
  assert.equal(win.set['sec-ch-ua-platform'], '"Windows"');
  assert.equal(win.set['sec-ch-ua-mobile'], '?0');
  assert.match(win.set['sec-ch-ua'], /"Google Chrome";v="141"/);
  // GREASE 项不能省：少了它本身就是"这不是真 Chrome"的标记
  assert.match(win.set['sec-ch-ua'], /"Not\?A_Brand";v="24"/);

  assert.equal(secChHeaders('android').set['sec-ch-ua-mobile'], '?1');
  assert.match(secChHeaders('edge-win').set['sec-ch-ua'], /"Microsoft Edge";v="141"/);

  assert.deepEqual(secChHeaders('safari-mac'), {
    remove: ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'],
  });
  assert.equal(secChHeaders(''), null);
});

test('ua-shim：拿到配置之前，页面看到的还是浏览器真实值', () => {
  const page = loadPage();
  assert.equal(page.navigator.userAgent, REAL_UA);
  assert.equal(page.navigator.platform, 'MacIntel');
});

test('ua-shim：应用预设后 userAgent / appVersion / platform / vendor 一起变', () => {
  const page = loadPage();
  page.__crisploginApplyUa(uaStringFor('chrome-win'));

  assert.match(page.navigator.userAgent, /Windows NT 10\.0/);
  assert.match(page.navigator.appVersion, /^5\.0 \(Windows/, 'appVersion 是 UA 去掉 Mozilla/ 前缀');
  assert.equal(page.navigator.platform, 'Win32');
  assert.equal(page.navigator.vendor, 'Google');
});

test('ua-shim：userAgentData 跟着走；Safari 身份下它必须消失', () => {
  const page = loadPage();
  page.__crisploginApplyUa(uaStringFor('chrome-win'));
  assert.equal(page.navigator.userAgentData.platform, 'Windows');
  assert.equal(page.navigator.userAgentData.mobile, false);
  assert.ok(
    page.navigator.userAgentData.brands.some((b) => b.brand === 'Google Chrome'),
    '低熵 hints 里要有真品牌'
  );

  page.__crisploginApplyUa(uaStringFor('iphone'));
  assert.equal(page.navigator.userAgentData, undefined, '真 Safari 根本没有这个 API');
  assert.equal(page.navigator.platform, 'iPhone');
  assert.equal(page.navigator.maxTouchPoints, 5);
});

test('ua-shim：storage-shim 先解析出 UA 时，脚本一加载就生效', () => {
  // 没有 fragment 的标签页走异步，有 fragment 的走这条同步路
  const page = loadPage({ hint: uaStringFor('iphone') });
  assert.match(page.navigator.userAgent, /iPhone/);
});

test('ua-shim：桥接后发来的 ua 消息也能生效（用户自己开的标签页走这条）', () => {
  const page = loadPage();
  page.__deliver({ __crisplogin: 'ua', ua: uaStringFor('android') });
  assert.match(page.navigator.userAgent, /Android 15/);
  assert.equal(page.navigator.userAgentData.mobile, true);
});

test('ua-shim 的推导和 uaProfile 逐字段一致（两份代码不许漂）', () => {
  for (const preset of UA_PRESETS) {
    if (!preset.id) continue;
    const want = uaProfile(preset.id);
    const page = loadPage();
    page.__crisploginApplyUa(preset.ua);

    assert.equal(page.navigator.userAgent, want.ua, `${preset.id} · userAgent`);
    assert.equal(page.navigator.appVersion, want.appVersion, `${preset.id} · appVersion`);
    assert.equal(page.navigator.platform, want.navPlatform, `${preset.id} · platform`);
    assert.equal(page.navigator.vendor, want.vendor, `${preset.id} · vendor`);
    assert.equal(page.navigator.maxTouchPoints, want.maxTouchPoints, `${preset.id} · maxTouchPoints`);

    const data = page.navigator.userAgentData;
    if (!want.chromium) {
      assert.equal(data, undefined, `${preset.id} · 不该有 userAgentData`);
      continue;
    }
    assert.equal(data.platform, want.platform, `${preset.id} · userAgentData.platform`);
    assert.equal(data.mobile, want.mobile, `${preset.id} · userAgentData.mobile`);
    // 跨 realm 的数组不能直接 deepEqual（原型不同），摊成字符串、再摊成本 realm
    // 的数组，才比的是内容而不是"谁家的 Array"
    assert.deepEqual(
      [...data.brands.map((b) => `${b.brand}/${b.version}`)],
      want.brands.map((b) => `${b.brand}/${b.version}`),
      `${preset.id} · brands`
    );
  }
});
