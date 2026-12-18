/**
 * src/shared/license.js: ESM facade for the licensing chain
 *
 * The real work is in `lib/online-license.js` (classic script IIFE, line-for-line
 * isomorphic with crispip, pinned by test/license-parity.test.mjs). This file does
 * three things only:
 *   1. imports it (side effect: sets self.CgOnlineLicense);
 *   2. exposes the build-time injected config as a constant object;
 *   3. gives pages and the service worker a **named** import point instead of
 *      reaching for globals everywhere.
 *
 * Why config values are string placeholders:
 *   tools/build.mjs replaces these placeholder strings (quotes included) before
 *   obfuscation. Running the source directly (tests, debugging) it is just an
 *   ordinary string, so it does not throw ReferenceError and crash the module. The
 *   cost is that apiBase is then a placeholder string and network requests fail. To
 *   debug in source mode, run `npm run pack:staging` once.
 *
 * Why two numbers are guarded with `typeof`:
 *   After injection the line is `(typeof 360 !== 'undefined') ? 360 : 360`, which
 *   yields 360. Without injection the identifier `__CG_LICENSE_REFRESH_MIN__` does
 *   not exist, and a bare reference throws ReferenceError, taking down the module and
 *   the popup with it. `typeof` is the only form that does not throw on an undeclared
 *   identifier.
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
