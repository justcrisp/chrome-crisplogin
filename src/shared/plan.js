/**
 * src/shared/plan.js: how the plan (FREE / PRO) appears in the UI
 *
 * It has one place only: **the "PRO" tag after a feature name** (with a lock next to
 * it when locked, just "PRO" once unlocked). The 7.5px FREE sticker on the logo
 * corner was removed: it was unreadable at that size and only added noise next to
 * the title. Plan information lives here and in the licence section of the options
 * page.
 *
 * Why the state lives in a single `<html data-plan>` attribute:
 *   Whether the lock shows is a pure styling difference. As an attribute selector,
 *   rendering never has to walk the DOM again, and nodes built at runtime (like
 *   menus) follow automatically. They only have to look right (see `proTag()` in
 *   icons.js); whether the lock appears is decided by the root attribute alone.
 */
import { lockGlyph } from './icons.js';

export const PLAN_FREE = 'free';
export const PLAN_PRO = 'pro';

/**
 * 把当前档位落到界面上。三个页面（popup / 侧边栏 / 设置页）都在拿到
 * 授权状态之后调它 —— 幂等，可以每次渲染都调。
 *
 * @param {boolean} isPro 是不是 PRO（= 后台 `license.plan === 'pro'`）
 */
export function applyPlan(isPro) {
  if (typeof document === 'undefined') return;
  const pro = !!isPro;
  document.documentElement.setAttribute('data-plan', pro ? PLAN_PRO : PLAN_FREE);

  /* 静态 HTML 里的 PRO 标记还没有锁，补上。幂等：已经有了就不动。 */
  for (const tag of document.querySelectorAll('.pro-tag')) {
    if (!tag.querySelector('.pro-tag-lock')) tag.appendChild(lockGlyph());
  }
}
