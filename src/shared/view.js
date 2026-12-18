/**
 * iOS-style push transition, shared by popup and side panel.
 *
 * Open: the detail view pushes in from the right while the underlying page shifts
 * left by 26% and dims (iOS navigation stack push).
 * Close: plays in reverse; the view stays interactive during the animation, and
 * visibility is turned off only when it ends.
 * Back: press and drag from the left edge, moving with the finger; on release it
 * actually goes back only past 1/3, otherwise it springs back.
 *
 * State lives only in CSS classes (.is-open / .is-pushed / .is-dragging). JS writes
 * inline transform only during the drag and clears it as soon as the finger is
 * released, leaving the rest of the motion to CSS transitions. Otherwise the inline
 * value would pin the animation in place.
 */

import { watchBarLift } from './scroll-shadow.js';

const EDGE = 44; // 从左边缘多少像素内起手才算"右滑返回"
const AXIS_SLOP = 10; // 判定手势方向前允许的抖动
const COMMIT = 0.34; // 拖过视图宽度的这个比例才算数
const FALLBACK_PUSH = 26; // 读不到 CSS 变量时的兜底（与 --push 默认值一致）

/**
 * @param {object} opts
 * @param {HTMLElement} opts.view    要推入的详情视图（.view）
 * @param {HTMLElement} [opts.shell] 被推开的底层页面（.push-shell）
 * @param {HTMLElement} [opts.veil]  压在底层页面上的暗色层
 * @param {HTMLElement} [opts.trigger] 触发按钮，关闭后把焦点还回去
 * @param {Function} [opts.onOpen]
 * @param {Function} [opts.onClose]
 */
export function createPushView({ view, shell, veil, trigger, onOpen, onClose } = {}) {
  if (!view) return { open() {}, close() {}, toggle() {}, isOpen: () => false };

  // 打开时把焦点收进视图。焦点放在容器上而不是「返回」按钮上：
  // 按钮会立刻出现焦点环，看起来像被选中；容器拿焦点则 Tab 的第一站仍是返回键。
  if (!view.hasAttribute('tabindex')) view.setAttribute('tabindex', '-1');

  /* 视图标题栏的投影：只在 .view-body 真的滚动了才出现（见 ui.css 的
     `.view-hd.is-lifted`）。这里挂一次就够 —— 视图容器是常驻的，只是滑进滑出。 */
  watchBarLift(view.querySelector('.view-hd'), view.querySelector('.view-body'));

  let shown = false;
  let drag = null;

  const width = () => Math.round(view.getBoundingClientRect().width) || window.innerWidth;

  /** 底层页面的位移量（百分比）。从 CSS 的 --push 读，避免两处各写一个数字。 */
  function pushPct() {
    if (!shell) return 0;
    const raw = parseFloat(getComputedStyle(shell).getPropertyValue('--push'));
    return Number.isFinite(raw) ? raw : FALLBACK_PUSH;
  }

  /** 0 = 完全打开，1 = 完全收起。只在拖动 / 收尾时用。 */
  function paint(progress) {
    view.style.transform = progress ? `translateX(${progress * width()}px)` : '';
    if (shell) {
      shell.style.transform = progress ? `translateX(${-pushPct() * (1 - progress)}%)` : '';
    }
    if (veil) veil.style.opacity = progress ? String(1 - progress) : '';
  }

  function set(next) {
    if (next === shown) return;
    shown = next;

    view.classList.toggle('is-open', shown);
    if (veil) veil.classList.toggle('is-open', shown);
    if (shell) {
      shell.classList.toggle('is-pushed', shown);
      // 底层页面被推到左边后仍然可聚焦：Tab 会跑到看不见的地方，用 inert 挡掉
      shell.inert = shown;
    }

    // 清内联值必须放在改完类名之后：否则清的那一瞬间目标还是旧状态
    // （关闭时 `.is-pushed` 还在 → 位移先跳到 -26%，再被类名改回 0，看着会抖一下）
    paint(0);

    view.setAttribute('aria-hidden', shown ? 'false' : 'true');
    if (trigger) trigger.setAttribute('aria-expanded', shown ? 'true' : 'false');

    if (shown) {
      view.focus({ preventScroll: true });
      onOpen?.();
    } else {
      trigger?.focus?.({ preventScroll: true });
      onClose?.();
    }
  }

  function onDown(e) {
    if (!shown || drag) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.clientX > EDGE) return;
    drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, live: false };
  }

  function onMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x0;
    const dy = e.clientY - drag.y0;

    if (!drag.live) {
      // 先出现的是纵向手势 → 让给滚动，不要抢
      if (Math.abs(dy) > AXIS_SLOP && Math.abs(dy) > Math.abs(dx)) {
        drag = null;
        return;
      }
      if (dx < AXIS_SLOP) return;
      drag.live = true;
      view.classList.add('is-dragging');
    }

    e.preventDefault();
    drag.dx = Math.max(0, dx);
    paint(Math.min(1, drag.dx / width()));
  }

  function onUp(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    if (!d.live) return;

    // 先恢复过渡并让浏览器认一次，再改值；同一帧里改，过渡可能不生效
    view.classList.remove('is-dragging');
    void view.offsetWidth;

    if (d.dx / width() > COMMIT) set(false);
    paint(0);
  }

  view.addEventListener('pointerdown', onDown);
  // move / up 挂在 window 上：手指（或鼠标）滑出视图边界时手势不能断
  window.addEventListener('pointermove', onMove, { passive: false });
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);

  return {
    open: () => set(true),
    close: () => set(false),
    toggle: () => set(!shown),
    isOpen: () => shown,
  };
}
