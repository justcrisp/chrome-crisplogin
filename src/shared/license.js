/**
 * src/shared/license.js —— 授权链路的 ESM 门面
 *
 * 真正干活的是 `lib/online-license.js`（经典脚本 IIFE，与 crispip 逐行同构，
 * 由 test/license-parity.test.mjs 钉住）。这个文件只做三件事：
 *   1. 把它 import 进来（副作用：挂上 self.CgOnlineLicense）；
 *   2. 把打包期注入的配置暴露成一个常量对象；
 *   3. 给页面 / SW 一个**有名字**的导入点，别到处摸全局。
 *
 * 为什么配置要写成字符串占位符：
 *   tools/build.mjs 在**混淆之前**按字面量替换这些占位串（连引号一起换）。
 *   所以直接跑源码（测试 / 调试）时它就是一个普通字符串，不会抛
 *   ReferenceError 把整个模块带崩 —— 代价是那时候 apiBase 是占位串，
 *   联网请求会失败。要在源码状态下联调，跑一次 `npm run pack:staging`。
 *
 * 为什么两个数字用 `typeof` 守卫：
 *   注入后那行是 `(typeof 360 !== 'undefined') ? 360 : 360`，取到 360；
 *   没注入时 `__CG_LICENSE_REFRESH_MIN__` 这个标识符**根本不存在**，
 *   裸引用会抛 ReferenceError —— 整个模块连带 popup 一起打不开。
 *   `typeof` 是唯一不会在未声明标识符上抛错的形式。
 */

import '../../lib/online-license.js';

const REFRESH_MIN = (typeof __CG_LICENSE_REFRESH_MIN__ !== 'undefined')
  ? Number(__CG_LICENSE_REFRESH_MIN__) : 360;
const GRACE_DAYS = (typeof __CG_LICENSE_GRACE_DAYS__ !== 'undefined')
  ? Number(__CG_LICENSE_GRACE_DAYS__) : 14;

/** 打包期注入的配置。源码状态下是占位串 / 兜底值。 */
export const LICENSE_CFG = Object.freeze({
  apiBase: '__CG_LICENSE_API_BASE__',
  basePath: '__CG_LICENSE_BASE_PATH__',
  buyUrl: '__CG_LICENSE_BUY_URL__',
  jwtPublicKeyPem: '__CG_LICENSE_PUBLIC_KEY_PEM__',
  alarm: '__CG_LICENSE_ALARM__',
  refreshMinutes: REFRESH_MIN,
  graceDays: GRACE_DAYS,
});

/**
 * 在线授权命名空间。
 *
 * ⚠ 不要在模块顶层直接 `const L = self.CgOnlineLicense`：
 *   MV3 的 service worker 随时会被回收再启动，模块求值顺序与 popup 不同，
 *   而 `lib/online-license.js` 的 IIFE 只在**第一次 import 时**执行。
 *   用函数取值，谁调用谁拿，不依赖模块求值时机。
 */
export function onlineLicense() {
  const L = self.CgOnlineLicense;
  // 开发期的接线错误，不是给用户看的文案：打包漏了 lib/ 才会走到这里，留英文即可。
  if (!L) throw new Error('lib/online-license.js is not loaded (CgOnlineLicense missing on globalThis)');
  return L;
}

/** /api/verify 的完整地址；apiBase 为空时返回空串（调用方据此判断「没配」） */
export function verifyUrl() {
  const L = onlineLicense();
  const base = String(LICENSE_CFG.apiBase || '').replace(/\/+$/, '');
  if (!base) return '';
  return `${base}${L.normalizeBasePath(LICENSE_CFG.basePath)}/api/verify`;
}

/**
 * 没注入配置时的自检：打包漏了 / 直接跑了源码。
 *
 * ⚠ 这里**不能**写成「用正则去匹配占位串的形状」——
 *   那个正则字面量本身会被 tools/build.mjs 的「残留占位符」检查当成漏注入，
 *   于是打包永远失败。判据换成「是不是一个 http(s) 地址」，与 token 无关。
 */
export function configLooksInjected() {
  return /^https?:\/\//.test(String(LICENSE_CFG.apiBase || ''))
    && typeof LICENSE_CFG.refreshMinutes === 'number';
}
