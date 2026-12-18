/**
 * Inline small icons and icon buttons, shared by popup and side panel.
 *
 * Why SVG instead of single-character labels such as "名 / 复 / ×" (single Chinese
 * characters for rename, copy and delete): a snapshot row has three actions
 * (rename / copy / delete), and those characters do not look like icons and are hard
 * to rank by importance at a glance. Icon plus tooltip (title) saves space and avoids
 * picking a character for every action.
 *
 * All icons are 14×14 line icons and take currentColor: when a button's state colour
 * changes, the icon changes with it, with no second set of images per state.
 */
import { t } from './i18n.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const PATHS = {
  // 铅笔
  rename: ['M9.4 2.8 11.2 4.6 5.3 10.5 2.8 11.2 3.5 8.7Z', 'M8.2 4 10 5.8'],
  // 两张纸
  copy: [
    'M8.6 5.2H5.4a1 1 0 0 0-1 1v4.6a1 1 0 0 0 1 1h3.2a1 1 0 0 0 1-1V6.2a1 1 0 0 0-1-1Z',
    'M8.6 3.2H4.4a1 1 0 0 0-1 1v4.2',
  ],
  // 垃圾桶
  trash: [
    'M2.8 4.2h8.4',
    'M5.6 4.2V3.1a.8.8 0 0 1 .8-.8h1.2a.8.8 0 0 1 .8.8v1.1',
    'M4.1 4.2l.5 6.3a1 1 0 0 0 1 .9h2.8a1 1 0 0 0 1-.9l.5-6.3',
  ],
  // 带出去：方框 + 一支向外指的箭头
  open: [
    'M6.4 2.6H3.5a1.1 1.1 0 0 0-1.1 1.1v6.8a1.1 1.1 0 0 0 1.1 1.1h6.8a1.1 1.1 0 0 0 1.1-1.1V7.6',
    'M8.6 2.6h3v3',
    'M11.4 2.8 6.6 7.6',
  ],
  // 书签：记住的站点。不用"清单"（三条横线）—— 那个读起来像"更多设置"，
  // 也不和「⋮」的竖排三点撞形。
  bookmark: ['M3.9 2.4h6.2a.9.9 0 0 1 .9.9v8.3l-4-2.7-4 2.7V3.3a.9.9 0 0 1 .9-.9Z'],
  /*
   * 导出 / 导入：一个托盘，箭头朝外 / 朝里。
   *
   * 两者只差箭头方向 —— 这正是它们的语义差别（"拿出去"和"放进来"），
   * 托盘那三笔共用一套坐标，并排出现时一眼能看出是一对反操作。
   */
  export: ['M7 8.6V2.4', 'M4.6 4.8 7 2.4l2.4 2.4', 'M2.6 8.4v2.4a1 1 0 0 0 1 1h6.8a1 1 0 0 0 1-1V8.4'],
  import: ['M7 2.4v6.2', 'M4.6 6.2 7 8.6l2.4-2.4', 'M2.6 8.4v2.4a1 1 0 0 0 1 1h6.8a1 1 0 0 0 1-1V8.4'],
  /*
   * 向右的尖角：这一项后面还有一层。
   *
   * 只画半个折线（不是三角形）：填充的三角在 12px 下会糊成一团墨点，
   * 而它要表达的是"还有一级"，不是"这里有内容"。
   * 和 popup 的「返回」用的 `‹` 是同一个形状，只是朝向相反 —— 同一个手势语言。
   */
  chevron: ['M5.8 3.4 9.4 7l-3.6 3.6'],
};

/**
 * 实心圆点（"更多"那三个点）。
 *
 * 不走 PATHS：`stroke-linecap: round` 画零长度线段能凑出圆点，但直径只有
 * 1.4px（等于线宽），缩到 13px 的按钮里几乎看不见。这里直接画 <circle>，
 * 大小可以单独给，形状也不会跟着线宽变。
 * 值是 [cx, cy, r]。
 */
const DOTS = {
  more: [
    [7, 3.3, 0.85],
    [7, 7, 0.85],
    [7, 10.7, 0.85],
  ],
};

/** 生成一个图标节点（默认 13px）。 */
export function icon(name, size = 13) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 14 14');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.4');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of PATHS[name] || []) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  for (const [cx, cy, r] of DOTS[name] || []) {
    const dot = document.createElementNS(SVG_NS, 'circle');
    dot.setAttribute('cx', String(cx));
    dot.setAttribute('cy', String(cy));
    dot.setAttribute('r', String(r));
    dot.setAttribute('fill', 'currentColor');
    dot.setAttribute('stroke', 'none');
    svg.appendChild(dot);
  }
  return svg;
}

/**
 * 「PRO」标记上那把锁 —— 没解锁时才露出来（显隐由 CSS 按 `<html data-plan>` 决定）。
 *
 * 为什么锁体实心、锁梁才描边：这枚图标最终只有 7px，
 * 全描边的话线宽会落到 0.7px，在视网膜屏上就是一团灰点，看不出是把锁。
 */
export function lockGlyph(size = 9) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 14 14');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('class', 'pro-tag-lock');
  svg.setAttribute('aria-hidden', 'true');

  const shackle = document.createElementNS(SVG_NS, 'path');
  shackle.setAttribute('d', 'M4.6 6.6V4.6a2.4 2.4 0 0 1 4.8 0v2');
  shackle.setAttribute('fill', 'none');
  shackle.setAttribute('stroke', 'currentColor');
  shackle.setAttribute('stroke-width', '1.9');
  shackle.setAttribute('stroke-linecap', 'round');

  const body = document.createElementNS(SVG_NS, 'rect');
  body.setAttribute('x', '2.9');
  body.setAttribute('y', '6.5');
  body.setAttribute('width', '8.2');
  body.setAttribute('height', '6.2');
  body.setAttribute('rx', '1.7');
  body.setAttribute('fill', 'currentColor');

  svg.append(shackle, body);
  return svg;
}

/**
 * 功能名后面那枚「PRO」标记（带锁）。
 *
 * 静态 HTML 里写的是 `<span class="pro-tag">PRO</span>`，锁由 `applyPlan()` 补；
 * 菜单项是运行时拼的，所以走这个工厂。两条路必须长得一模一样 ——
 * 同一个"要不要钱"的标记，在开关行和菜单里出现两种样子是最容易漏的那种不一致。
 */
export function proTag() {
  const span = document.createElement('span');
  span.className = 'pro-tag';
  // 先写字再挂图标（不是反过来）：顺序读出来是「PRO 🔒」，
  // 而 textContent 先赋值、后 appendChild 在真 DOM 里就是 [文字节点, <svg>]。
  span.textContent = 'PRO';
  span.appendChild(lockGlyph());
  return span;
}

/**
 * 行内图标按钮。
 *
 * @param {object} opts
 * @param {string} opts.icon     PATHS 里的名字
 * @param {string} opts.label    动作名（"改名"），悬浮提示的第一段
 * @param {string} [opts.hint]   这个动作到底做什么，悬浮提示的第二段
 * @param {boolean} [opts.danger] 危险动作：两步确认
 */
export function actionButton({
  icon: name,
  label,
  hint = '',
  onClick,
  danger = false,
  disabled = false,
  armed = false,
} = {}) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `icon-btn${danger ? ' danger' : ''}`;
  btn.appendChild(icon(name));
  btn.title = hint ? `${label} · ${hint}` : label;
  btn.setAttribute('aria-label', label);
  btn.disabled = disabled;
  if (disabled) return btn;

  if (armed && danger) {
    // 两步确认：第一次点变成「🗑 删除？」，3 秒内再点才真的执行（不弹 confirm，弹窗会关掉 popup）
    let armedNow = false;
    let timer = null;
    const idleTitle = hint ? `${label} · ${hint}` : label;
    // 确认文案走属性、由 CSS 的 ::after 画出来：22px 的图标按钮只换个颜色，
    // 用户会当成"点了没反应"（这是删除快照被报过两次的那个观感）。
    // 问号跟着语言走：西语是 ¿…?、日语是全角 ？、法语前面还多一个空格，
    // 写死一个全角 `？` 在英文界面上就是一个中文标点。
    btn.setAttribute('data-armed', t('action.armed', { label }));
    // 第二次点击必须把事件传下去：调用方写的是 `onClick: (e) => del(p, e.currentTarget)`，
    // 少传一个参数就是 `undefined.currentTarget` —— 抛在事件回调里，界面上表现为
    // "按钮点了没反应"（删除快照就这么静默失效过一轮）。
    btn.addEventListener('click', async (event) => {
      if (!armedNow) {
        armedNow = true;
        btn.classList.add('armed');
        btn.title = t('action.again', { label });
        timer = setTimeout(() => {
          armedNow = false;
          btn.classList.remove('armed');
          btn.title = idleTitle;
        }, 3000);
        return;
      }
      clearTimeout(timer);
      armedNow = false;
      btn.classList.remove('armed');
      await onClick(event);
    });
    return btn;
  }

  btn.addEventListener('click', onClick);
  return btn;
}

/**
 * 图标按钮的忙碌态。
 *
 * 不能用 `rpc.js` 的 `withBusy()`：它会把 `textContent` 换成"…"，
 * 图标按钮的内容是一个 <svg>，换掉就再也回不来了（按钮变成空白的方块）。
 * 这里只加类名 + 禁用，形状不动。
 */
export async function iconBusy(btn, fn, onError) {
  if (!btn) {
    try {
      return await fn();
    } catch (e) {
      if (onError) onError(e);
      return null;
    }
  }
  btn.disabled = true;
  btn.classList.add('is-busy');
  try {
    return await fn();
  } catch (e) {
    if (onError) onError(e);
    return null;
  } finally {
    btn.classList.remove('is-busy');
    btn.disabled = false;
  }
}
