/**
 * The sticky bar's shadow appears only when it actually covers content.
 *
 * A permanent shadow is fake: at the top of the scroll there is nothing under the
 * bar, so the shadow lands on the first line of text and looks like dirt. This is
 * where "add depth" most often goes wrong, and it looks worse than no shadow.
 * So this does one thing: after scrolling a little, add .is-lifted to the bar, and
 * CSS attaches the shadow to that class.
 *
 * Threshold is 2px rather than 0: during zoom, rubber-band bounce or the end of
 * momentum scrolling, Chrome can report scrollTop values like 0.5. A strict `> 0`
 * makes the shadow flicker.
 */

const LIFT_AT = 2;

/**
 * @param {Element} bar      要抬起来的栏（.hd / .sp-hd / .view-hd / .nav）
 * @param {Element} [scroller] 滚动容器；不给就是 window
 * @returns {() => void} 解绑函数
 */
export function watchBarLift(bar, scroller = null) {
  if (!bar) return () => {};

  const readTop = () =>
    scroller ? scroller.scrollTop : window.scrollY || document.documentElement.scrollTop;

  let raf = 0;
  const sync = () => {
    raf = 0;
    bar.classList.toggle('is-lifted', readTop() > LIFT_AT);
  };
  /* 滚动事件一帧可能来好几次，用 rAF 合并 —— 这里改的是 class，
     每帧最多一次重排，不合并会在长列表上掉帧。 */
  const onScroll = () => {
    if (raf) return;
    raf = requestAnimationFrame(sync);
  };

  const target = scroller || window;
  target.addEventListener('scroll', onScroll, { passive: true });
  /* 立刻同步一次：从别处返回（比如推入视图关掉）时可能已经不在顶部了 */
  sync();

  return () => {
    target.removeEventListener('scroll', onScroll);
    if (raf) cancelAnimationFrame(raf);
  };
}
