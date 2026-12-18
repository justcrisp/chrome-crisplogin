/**
 * src/shared/plan.js —— 档位（FREE / PRO）在界面上的表达
 *
 * 只有一个落点：**功能名后面的「PRO」标记**（没解锁时旁边带一把锁，解锁后只剩「PRO」）。
 * logo 角标那枚 7.5px 的 FREE 贴纸已经删掉 —— 它压在图标角上读不出来，
 * 只在标题旁多一块噪点；档位信息留给这里和设置页的授权区。
 *
 * 为什么状态只落在 `<html data-plan>` 一个属性上：
 *   「带不带锁」是纯样式差异，写成一个属性选择器，每次渲染就不必去翻一遍 DOM；
 *   菜单那种运行时拼出来的节点也能自动跟上 —— 它只负责长得对（见 icons.js 的
 *   `proTag()`），要不要露锁由根属性一个人说了算。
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
